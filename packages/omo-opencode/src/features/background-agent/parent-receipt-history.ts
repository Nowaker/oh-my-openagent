import type { ParentWakeReceipt } from "../running-jobs/types"
import type { PendingParentWake } from "./parent-wake-dedupe"
import type { ParentWakeDispatchedTracker } from "./parent-wake-dispatched-tracker"
import { runNoticesHistoryFloor } from "./parent-wake-history-floor"
import { identifyRunWakePart } from "./parent-wake-run-notice"
import type { ParentWakeSessionInspector } from "./parent-wake-session-inspector"
import type { ParentWakeHistory, ParentWakeSessionMessage } from "./parent-wake-session-message"

/** The wait after a receipt's first read of the whole history. It doubles with every further one. */
const WHOLE_READ_WAIT_MS = 10 * 60_000

/**
 * Reads a parent's history as far back as its held receipts, and a flush's pending wake, need. A recorded time only says
 * where to stop when everything sent was found by then: a clock that was set back, or a session that moved between
 * machines, can put a stored notice before the time its receipt has. One that is not found is looked for in the whole
 * history, and so is what a receipt over a day old needs, but each receipt waits longer before every further whole read,
 * whatever happens in the parent meanwhile. A read that failed on the way counts as one.
 */
export class ParentReceiptHistory {
  private readonly wholeReads = new Map<string, Map<string, { readonly againAt: number; readonly waitMs: number }>>()

  constructor(private readonly deps: {
    readonly dispatchedTracker: ParentWakeDispatchedTracker
    readonly sessionInspector: ParentWakeSessionInspector
  }) {}

  /** For the held receipts. With an undo that is not final, those over a day old cannot be decided and are left out. */
  readForReceipts(sessionID: string, undoPending: boolean): Promise<ParentWakeHistory | undefined> {
    return this.read(sessionID, { oldReceipts: !undoPending })
  }

  /** For a pending wake and the held receipts it is sent beside. Only a check of the receipts decides those over a day old. */
  readForWake(sessionID: string, wake: PendingParentWake,
    enough?: (messages: readonly ParentWakeSessionMessage[]) => boolean): Promise<ParentWakeHistory | undefined> {
    return this.read(sessionID, { oldReceipts: false, wake, enough })
  }

  forget(sessionID: string): void {
    this.wholeReads.delete(sessionID)
  }

  private async read(sessionID: string, input: { readonly oldReceipts: boolean; readonly wake?: PendingParentWake;
    readonly enough?: (messages: readonly ParentWakeSessionMessage[]) => boolean }): Promise<ParentWakeHistory | undefined> {
    const { dispatchedTracker, sessionInspector } = this.deps
    const held = dispatchedTracker.heldReceipts(sessionID)
    const retained: readonly ParentWakeReceipt[] = input.wake?.retainedReplyReceipts ?? []
    const waits = this.wholeReads.get(sessionID) ?? new Map<string, { readonly againAt: number; readonly waitMs: number }>()
    const known = new Set([...[...held].map(({ dispatchedRunPrompt }) => dispatchedRunPrompt?.key), ...retained.map(({ part }) => part.key)])
    for (const key of waits.keys()) if (!known.has(key)) waits.delete(key)
    const isDue = (key: string) => Date.now() >= (waits.get(key)?.againAt ?? 0)

    const receipts = new Set<PendingParentWake>()
    const needWhole = new Set<string>()
    const sent = new Set(retained.map(({ part }) => part.key))
    const notices = (input.wake?.notifications ?? []).map((notice) => {
      const sentAt = dispatchedTracker.firstSentAt(sessionID, notice, retained)
      if (sentAt !== undefined) sent.add(identifyRunWakePart(sessionID, notice).key)
      return { notice, sentAt }
    })
    for (const receipt of held) {
      const key = receipt.dispatchedRunPrompt?.key
      if (key === undefined || (receipt.oldReceipt && !input.oldReceipts)) continue
      // An old receipt looks for its result itself, which may be older than the receipt.
      const own = receipt.notifications.map((notice) => ({ notice, sentAt: receipt.oldReceipt ? undefined : receipt.dispatchedAt }))
      if (!receipt.oldReceipt) sent.add(key)
      else if (runNoticesHistoryFloor(sessionID, own) === undefined) {
        if (!isDue(key)) continue
        needWhole.add(key)
      }
      receipts.add(receipt)
      notices.push(...own)
    }
    if (notices.length === 0) return { messages: [], complete: true, receipts }

    const notIn = (messages: readonly ParentWakeSessionMessage[]) => {
      const stored = new Set(messages.flatMap((row) => row.parts?.map((part) => part.metadata?.omoParentWake) ?? []))
      return [...sent].filter((key) => !stored.has(key))
    }
    const history = await sessionInspector.loadMessages(sessionID, true, input.enough, runNoticesHistoryFloor(sessionID, notices),
      (messages) => !notIn(messages).some(isDue))
    if (!history) return undefined
    const missing = notIn(history.messages)
    const isSeen = (key: string | undefined) => key !== undefined && sent.has(key) && !missing.includes(key)
    for (const receipt of receipts) if (isSeen(receipt.dispatchedRunPrompt?.key)) delete receipt.neverSeen
    if (input.wake && retained.some(({ neverSeen, part }) => neverSeen && isSeen(part.key))) {
      input.wake.retainedReplyReceipts = retained.map(({ neverSeen, ...receipt }) =>
        ({ ...receipt, ...(neverSeen && !isSeen(receipt.part.key) && { neverSeen }) }))
    }
    if (history.complete || !input.enough?.(history.messages)) {
      const tried = [...needWhole, ...missing.filter((key) => history.fromStart || (!history.complete && isDue(key)))]
      for (const key of sent) if (!missing.includes(key)) waits.delete(key)
      for (const key of tried) {
        const waitMs = (waits.get(key)?.waitMs ?? WHOLE_READ_WAIT_MS / 2) * 2
        waits.set(key, { waitMs, againAt: Date.now() + waitMs })
      }
    }
    if (waits.size > 0) this.wholeReads.set(sessionID, waits)
    else this.wholeReads.delete(sessionID)
    return { ...history, receipts, ...(!history.fromStart && { unproven: new Set(missing) }) }
  }
}
