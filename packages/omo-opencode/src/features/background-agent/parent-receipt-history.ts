import type { ParentWakeReceipt } from "../running-jobs/types"
import { OLD_RESULT_AGE_MS } from "./constants"
import type { PendingParentWake } from "./parent-wake-dedupe"
import type { ParentWakeDispatchedTracker } from "./parent-wake-dispatched-tracker"
import { type HeldNotice, runNoticesHistoryFloor } from "./parent-wake-history-floor"
import { identifyRunWakePart } from "./parent-wake-run-notice"
import type { ParentWakeSessionInspector } from "./parent-wake-session-inspector"
import type { ParentWakeHistory, ParentWakeSessionMessage } from "./parent-wake-session-message"

/** The wait after the first far read made for a sent part. It doubles with every further one, up to one read a day. */
const FAR_READ_WAIT_MS = 10 * 60_000
const FAR_READ_MAX_WAIT_MS = 24 * 60 * 60_000

type Waits = Map<string, { readonly againAt: number; readonly waitMs: number }>

/**
 * Reads a parent's history as far back as its held receipts, and a flush's pending wake, need. A recorded time only says
 * where to stop when everything sent was found by then: a clock that was set back, or a session that moved between
 * machines, can put a stored notice before the time its receipt has. One that is not found is looked for in the whole
 * history.
 *
 * A far read is one that goes on for a part that is not found, or back to one sent over a day ago. Each part waits
 * longer before every further far read made for it, whatever happens in the parent meanwhile, and a failed read counts.
 */
export class ParentReceiptHistory {
  private readonly farReads = new Map<string, Waits>()

  constructor(private readonly deps: {
    readonly dispatchedTracker: ParentWakeDispatchedTracker
    readonly sessionInspector: ParentWakeSessionInspector
  }) {}

  /** For the held receipts. With an undo that is not final, those restored over a day old cannot be decided and are left out. */
  readForReceipts(sessionID: string, undoPending: boolean): Promise<ParentWakeHistory | undefined> {
    return this.read(sessionID, { restoredOld: !undoPending })
  }

  /** For a pending wake and the held receipts it is sent beside. Only a check of the receipts decides those restored over a day old. */
  readForWake(sessionID: string, wake: PendingParentWake,
    enough?: (messages: readonly ParentWakeSessionMessage[]) => boolean): Promise<ParentWakeHistory | undefined> {
    return this.read(sessionID, { restoredOld: false, wake, enough })
  }

  forget(sessionID: string): void {
    this.farReads.delete(sessionID)
  }

  private async read(sessionID: string, input: { readonly restoredOld: boolean; readonly wake?: PendingParentWake;
    readonly enough?: (messages: readonly ParentWakeSessionMessage[]) => boolean }): Promise<ParentWakeHistory | undefined> {
    const { dispatchedTracker, sessionInspector } = this.deps
    const held = dispatchedTracker.heldReceipts(sessionID)
    const retained: readonly ParentWakeReceipt[] = input.wake?.retainedReplyReceipts ?? []
    const waits: Waits = this.farReads.get(sessionID) ?? new Map()
    const known = new Set([...[...held].map(({ dispatchedRunPrompt }) => dispatchedRunPrompt?.key), ...retained.map(({ part }) => part.key)])
    for (const key of waits.keys()) if (!known.has(key)) waits.delete(key)
    const isDue = (key: string) => Date.now() >= (waits.get(key)?.againAt ?? 0)

    const receipts = new Set<PendingParentWake>()
    const sent = new Set(retained.map(({ part }) => part.key))
    /** Sent over a day ago; `far` are the ones this read goes back to. */
    const old = new Set<string>()
    const far = new Set<string>()
    const postponed: { readonly key: string; readonly receipt: PendingParentWake }[] = []
    const goesBackTo = (key: string, sentAt: number | undefined) => {
      if (sentAt === undefined || Date.now() - sentAt <= OLD_RESULT_AGE_MS) return true
      old.add(key)
      if (!isDue(key)) return false
      far.add(key)
      return true
    }
    const notices: HeldNotice[] = []
    for (const notice of input.wake?.notifications ?? []) {
      const sentAt = dispatchedTracker.firstSentAt(sessionID, notice, retained)
      if (sentAt === undefined) {
        notices.push({ notice })
        continue
      }
      const { key } = identifyRunWakePart(sessionID, notice)
      sent.add(key)
      if (goesBackTo(key, sentAt)) notices.push({ notice, sentAt })
    }
    for (const receipt of held) {
      const key = receipt.dispatchedRunPrompt?.key
      if (key === undefined) continue
      if (receipt.oldReceipt) {
        // It looks for its result itself, which may be older than the receipt.
        if (!input.restoredOld || !goesBackTo(key, receipt.dispatchedAt)) continue
        receipts.add(receipt)
        notices.push(...receipt.notifications.map((notice) => ({ notice })))
        continue
      }
      sent.add(key)
      if (!goesBackTo(key, receipt.dispatchedAt)) {
        postponed.push({ key, receipt })
        continue
      }
      receipts.add(receipt)
      notices.push(...receipt.notifications.map((notice) => ({ notice, sentAt: receipt.dispatchedAt })))
    }
    if (notices.length === 0 && postponed.length === 0 && !input.wake) return { messages: [], complete: true, receipts }

    const notIn = (messages: readonly ParentWakeSessionMessage[]) => {
      const stored = new Set(messages.flatMap((row) => row.parts?.map((part) => part.metadata?.omoParentWake) ?? []))
      return [...sent].filter((key) => !stored.has(key))
    }
    // With nothing to go back to, the newest page shows whether something postponed is near enough to be decided.
    const since = notices.length > 0 ? runNoticesHistoryFloor(sessionID, notices) : Date.now()
    const history = await sessionInspector.loadMessages(sessionID, true, input.enough, since, (messages) => !notIn(messages).some(isDue))
    const missing = notIn(history?.messages ?? [])
    if (!history || history.complete || !input.enough?.(history.messages)) {
      for (const key of missing) if (isDue(key) && (history?.fromStart || !history?.complete)) far.add(key)
      for (const key of sent) if (!missing.includes(key) && !old.has(key)) waits.delete(key)
      for (const key of far) {
        const waitMs = Math.min((waits.get(key)?.waitMs ?? FAR_READ_WAIT_MS / 2) * 2, FAR_READ_MAX_WAIT_MS)
        waits.set(key, { waitMs, againAt: Date.now() + waitMs })
      }
    }
    if (waits.size > 0) this.farReads.set(sessionID, waits)
    else this.farReads.delete(sessionID)
    if (!history) return undefined
    for (const { key, receipt } of postponed) if (!missing.includes(key)) receipts.add(receipt)
    return { ...history, receipts, ...(!history.fromStart && { unproven: new Set(missing) }) }
  }
}
