import type { ParentWakeReceipt } from "../running-jobs/types"
import { OLD_RESULT_AGE_MS } from "./constants"
import type { PendingParentWake } from "./parent-wake-dedupe"
import type { ParentWakeDispatchedTracker } from "./parent-wake-dispatched-tracker"
import { type HeldNotice, runNoticesHistoryFloor } from "./parent-wake-history-floor"
import { identifyRunWakePart } from "./parent-wake-run-notice"
import { createdBefore, type ParentWakeSessionInspector } from "./parent-wake-session-inspector"
import type { ParentWakeHistory, ParentWakeSessionMessage } from "./parent-wake-session-message"

/** The wait after the first far look for a sent part. It doubles with every further one, up to one look a day. */
const FAR_LOOK_WAIT_MS = 10 * 60_000
const FAR_LOOK_MAX_WAIT_MS = 24 * 60 * 60_000

type FarLook = {
  readonly againAt: number
  readonly waitMs: number
  /** The message the part was found in, and the end of its turn, as far as that was there. */
  readonly messageID?: string
  readonly turnEnd?: string
}

type Messages = readonly ParentWakeSessionMessage[]

/**
 * Reads a parent's history as far back as its held receipts, and a flush's pending wake, need: to the start of a run or
 * the recorded sending of what was sent within a day. The rest takes a far look, which goes on from there until it is
 * found: a part sent over a day ago, and one that is not where its receipt says, because a clock was set back or the
 * session moved between machines. Each part waits longer before every further far look, whatever happens in the parent
 * meanwhile, unless the turn that had it ends. A failed look counts.
 *
 * A result that was not sent yet never waits for a far look, and one that fails takes nothing from what was read before.
 * What is enough for a result is not enough for a reminder of it, which takes a look of its own that did not fail.
 */
export class ParentReceiptHistory {
  private readonly farLooks = new Map<string, Map<string, FarLook>>()

  constructor(private readonly deps: {
    readonly dispatchedTracker: ParentWakeDispatchedTracker
    readonly sessionInspector: ParentWakeSessionInspector
  }) {}

  /** For the held receipts. With an undo that is not final, those restored over a day old cannot be decided and are left out. */
  readForReceipts(sessionID: string, undoPending: boolean): Promise<ParentWakeHistory | undefined> {
    return this.read(sessionID, { restoredOld: !undoPending })
  }

  /** For a pending wake. Held receipts it is sent beside are decided as far as this shows them; their far looks are their own check's. */
  readForWake(sessionID: string, wake: PendingParentWake, enough?: (messages: Messages) => boolean): Promise<ParentWakeHistory | undefined> {
    return this.read(sessionID, { restoredOld: false, wake, enough })
  }

  /**
   * For reminders that a read for the wake says are owed, back to where one could have been stored: the start of the
   * run, or of the history without its record. Undefined while an earlier look that failed makes them wait.
   */
  async readForReminders(sessionID: string, wake: PendingParentWake, notices: ReadonlySet<string>): Promise<ParentWakeHistory | undefined> {
    const looks = this.farLooks.get(sessionID)
    const isDue = (notice: string) => Date.now() >= (looks?.get(reminderLook(sessionID, notice))?.againAt ?? 0)
    return [...notices].some(isDue) ? this.read(sessionID, { restoredOld: false, wake, reminders: notices }) : undefined
  }

  /** This wake is owed a reminder, at once or from a time on: the reads that send it need not wait any longer than that. */
  allowLook(sessionID: string, wake: PendingParentWake, from = 0): void {
    const looks = this.farLooks.get(sessionID)
    const keys = [...(wake.retainedReplyReceipts ?? []).map(({ part }) => part.key),
      ...wake.notifications.flatMap((notice) => [identifyRunWakePart(sessionID, notice).key, reminderLook(sessionID, notice)])]
    for (const key of keys) {
      const last = looks?.get(key)
      if (last) looks?.set(key, { ...last, againAt: Math.min(last.againAt, from) })
    }
  }

  forget(sessionID: string): void {
    this.farLooks.delete(sessionID)
  }

  private async read(sessionID: string, { restoredOld, wake, enough, reminders }: { readonly restoredOld: boolean; readonly wake?: PendingParentWake;
    readonly enough?: (messages: Messages) => boolean; readonly reminders?: ReadonlySet<string> }): Promise<ParentWakeHistory | undefined> {
    const { dispatchedTracker, sessionInspector } = this.deps
    const held = dispatchedTracker.heldReceipts(sessionID)
    const retained: readonly ParentWakeReceipt[] = wake?.retainedReplyReceipts ?? []
    const looks = this.farLooks.get(sessionID) ?? new Map<string, FarLook>()
    const notices = new Set(wake?.notifications)
    // What nobody asked for in a day after it was due is over. A read knows only its own parts, not all that still wait.
    for (const [key, { againAt }] of looks) if (Date.now() - againAt > FAR_LOOK_MAX_WAIT_MS && againAt > 0) looks.delete(key)
    const isDue = (key: string) => Date.now() >= (looks.get(key)?.againAt ?? 0)
    const isOld = (sentAt = Infinity) => Date.now() - sentAt > OLD_RESULT_AGE_MS
    const sentAtOf = (notice: string) => dispatchedTracker.firstSentAt(sessionID, notice, retained)

    const near: HeldNotice[] = []
    const ofWake = new Set(retained.map(({ part }) => part.key))
    for (const notice of notices) {
      const sentAt = sentAtOf(notice)
      if (sentAt !== undefined) ofWake.add(identifyRunWakePart(sessionID, notice).key)
      if (!isOld(sentAt)) near.push({ notice, sentAt })
    }
    const sent = new Set(ofWake)
    const receipts = new Set<PendingParentWake>()
    const farther: { readonly key: string; readonly receipt: PendingParentWake }[] = []
    /** The notices of restored receipts, which look for their result itself: it may be older than the receipt. */
    const restored: HeldNotice[] = []
    const looked = new Set<string>()
    for (const receipt of held) {
      const key = receipt.dispatchedRunPrompt?.key
      if (key === undefined || (receipt.oldReceipt && !restoredOld)) continue
      if (receipt.oldReceipt) {
        farther.push({ key, receipt })
        if (!isDue(key)) continue
        looked.add(key)
        restored.push(...receipt.notifications.map((notice) => ({ notice })))
        continue
      }
      sent.add(key)
      if (isOld(receipt.dispatchedAt)) {
        farther.push({ key, receipt })
        continue
      }
      receipts.add(receipt)
      near.push(...receipt.notifications.map((notice) => ({ notice, sentAt: receipt.dispatchedAt })))
    }
    if (!wake && near.length === 0 && farther.length === 0) return { messages: [], complete: true, receipts }

    // As far as a reminder can be stored: `sentAt` limits where its notice is, but a clock set back since puts it before.
    const reminderSince = new Map([...notices].map((notice) => [notice, runNoticesHistoryFloor(sessionID, [{ notice }])]))
    const showsReminder = (notice: string, messages: Messages) => {
      const since = reminderSince.get(notice)
      return since !== undefined && createdBefore(messages[0], since)
    }
    const mayLook = !wake || reminders !== undefined || [...notices].every((notice) => sentAtOf(notice) !== undefined)
    /** What to look farther back for now. Asked again on every page: a result queued meanwhile ends a wake's look. */
    const wanted = (messages: Messages): string[] => {
      if (!mayLook || wake?.notifications.some((notice) => !notices.has(notice))) return []
      const found = storedParts(messages)
      return [...[...wake ? ofWake : sent].filter((key) => {
        const { messageID, turnEnd } = looks.get(key) ?? {}
        const end = messageID === undefined ? undefined : turnEndAfter(messages, messageID)
        return !found.has(key) && (isDue(key) || (end !== undefined && end !== turnEnd))
      }), ...[...reminders ?? []].filter((notice) => !showsReminder(notice, messages)).map((notice) => reminderLook(sessionID, notice)).filter(isDue)]
    }
    const restoredSince = restored.length > 0 ? runNoticesHistoryFloor(sessionID, restored) : undefined
    const showsRestored = (messages: Messages) => restoredSince !== undefined && createdBefore(messages[0], restoredSince)
    const history = await sessionInspector.loadMessages(sessionID, true, enough,
      near.length > 0 ? runNoticesHistoryFloor(sessionID, near) : Date.now(), (messages) => {
        const keys = wanted(messages)
        for (const key of keys) looked.add(key)
        return keys.length > 0 || (restored.length > 0 && !showsRestored(messages))
      })
    const messages = history?.messages ?? []
    const found = storedParts(messages)
    if (!history || history.complete || !enough?.(messages)) {
      for (const key of wanted(messages)) looked.add(key)
      for (const key of sent) if (found.has(key) && !looked.has(key)) looks.delete(key)
      for (const key of looked) {
        const last = looks.get(key)
        const waitMs = Math.min((last?.waitMs ?? FAR_LOOK_WAIT_MS / 2) * 2, FAR_LOOK_MAX_WAIT_MS)
        const messageID = found.get(key) ?? last?.messageID
        looks.set(key, { waitMs, againAt: Date.now() + waitMs, messageID,
          turnEnd: (messageID === undefined ? undefined : turnEndAfter(messages, messageID)) ?? last?.turnEnd })
      }
    }
    if (looks.size > 0) this.farLooks.set(sessionID, looks)
    else this.farLooks.delete(sessionID)
    if (!history) return undefined
    for (const { key, receipt } of farther) {
      if (found.has(key) || history.fromStart || (receipt.oldReceipt && looked.has(key) && showsRestored(messages))) receipts.add(receipt)
    }
    return { ...history, receipts, ...(wake && { notices }), ...(!history.fromStart && {
      unproven: new Set([...sent].filter((key) => !found.has(key))),
      reminderUnproven: new Set([...notices].filter((notice) => !showsReminder(notice, messages))),
    }) }
  }
}

/** The key of the far look for a notice's reminders, apart from the one for the notice. */
function reminderLook(sessionID: string, notice: string): string {
  return `reminder ${identifyRunWakePart(sessionID, notice).key}`
}

/** The sent parts in these messages, each with its message. */
function storedParts(messages: Messages): Map<string, string | undefined> {
  return new Map(messages.flatMap((row) => row.parts?.flatMap(({ metadata }) =>
    typeof metadata?.omoParentWake === "string" ? [[metadata.omoParentWake, row.info?.id ?? row.id] as const] : []) ?? []))
}

/** The first step that ended a turn, from the last one these messages show for this message on. */
function turnEndAfter(messages: Messages, messageID: string): string | undefined {
  const isStep = (row: ParentWakeSessionMessage) => (row.info?.role ?? row.role) === "assistant"
  const last = messages.findLastIndex((row) => isStep(row) && row.info?.parentID === messageID)
  if (last < 0) return undefined
  const end = messages.slice(last).find((row) => {
    const finish = row.info?.finish ?? row.finish
    return isStep(row) && (row.info?.time?.completed ?? row.time?.completed) !== undefined && finish !== "tool-calls" && finish !== "tool_calls"
  })
  return end?.info?.id ?? end?.id
}
