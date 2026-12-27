import type { PendingParentWake } from "./parent-wake-dedupe"
import type { ParentWakeDispatchedTracker } from "./parent-wake-dispatched-tracker"
import type { ParentHistoryChanges } from "./parent-wake-history-changes"
import { runNoticesHistoryFloor } from "./parent-wake-history-floor"
import { identifyRunWakePart } from "./parent-wake-run-notice"
import type { ParentWakeSessionInspector } from "./parent-wake-session-inspector"
import type { ParentWakeHistory, ParentWakeSessionMessage } from "./parent-wake-session-message"

/**
 * Reads a parent's history as far back as its held receipts, and a flush's pending wake, need. A recorded time only says
 * where to stop when everything sent was found by then: a clock that was set back, or a session that moved between
 * machines, can put a stored notice before the time its receipt has. One that is not found is looked for in the whole
 * history once, and again only after the history changed.
 */
export class ParentReceiptHistory {
  private readonly missing = new Map<string, { readonly revision: number; readonly keys: ReadonlySet<string> }>()

  constructor(private readonly deps: {
    readonly dispatchedTracker: ParentWakeDispatchedTracker
    readonly sessionInspector: ParentWakeSessionInspector
    readonly historyChanges?: ParentHistoryChanges
  }) {}

  async read(sessionID: string, wake?: PendingParentWake,
    enough?: (messages: readonly ParentWakeSessionMessage[]) => boolean): Promise<ParentWakeHistory | undefined> {
    const { dispatchedTracker, sessionInspector, historyChanges } = this.deps
    const receipts = dispatchedTracker.heldReceipts(sessionID)
    const pending = (wake?.notifications ?? []).map((notice) =>
      ({ notice, sentAt: dispatchedTracker.firstSentAt(sessionID, notice, wake?.retainedReplyReceipts) }))
    const since = runNoticesHistoryFloor(sessionID, [...pending, ...dispatchedTracker.runWakeNotices(sessionID)])
    const revision = historyChanges?.watch(sessionID)
    const last = this.missing.get(sessionID)
    const lookedFor = last !== undefined && last.revision === revision ? last.keys : new Set<string>()
    const sent = new Set([
      ...[...receipts].flatMap(({ oldReceipt, dispatchedRunPrompt }) => !oldReceipt && dispatchedRunPrompt ? [dispatchedRunPrompt.key] : []),
      ...pending.flatMap(({ notice, sentAt }) => sentAt === undefined ? [] : [identifyRunWakePart(sessionID, notice).key]),
    ])
    const notIn = (messages: readonly ParentWakeSessionMessage[]) => {
      const stored = new Set(messages.flatMap((row) => row.parts?.map((part) => part.metadata?.omoParentWake) ?? []))
      return [...sent].filter((key) => !stored.has(key))
    }
    const history = await sessionInspector.loadMessages(sessionID, true, enough, since,
      (messages) => notIn(messages).every((key) => lookedFor.has(key)))
    if (!history) return undefined
    if (history.complete && revision !== undefined) {
      const keys = new Set(notIn(history.messages))
      if (keys.size > 0) this.missing.set(sessionID, { revision, keys })
      else this.missing.delete(sessionID)
    }
    return { ...history, receipts }
  }
}
