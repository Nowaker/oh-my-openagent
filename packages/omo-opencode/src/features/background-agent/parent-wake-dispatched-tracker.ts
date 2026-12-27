import { log } from "../../shared"
import { TaskRunStore } from "../running-jobs/task-run-store"
import { OLD_RESULT_AGE_MS } from "./constants"
import { buildOldResultsNotificationText, buildUnconfirmedNoticesText, tasksInNotice, type OldTaskResult } from "./background-task-notification-template"
import { oldNoticeStanding, oldResultStanding } from "./old-result-standing"
import { cloneParentWake, type PendingParentWake } from "./parent-wake-dedupe"
import { unrefTimerHandle } from "./parent-wake-timer-handle"
import { identifyRunWakePart, isRunRecoveryPointer, recoveryPointerRunID, storedRunNotice, terminalRunIDs } from "./parent-wake-run-notice"
import type { ParentWakeReceipt } from "../running-jobs/types"
import type { ParentWakeHistory } from "./parent-wake-session-message"

/**
 * Receipt checks that find nothing changed wait twice as long each time, up to this. An idle m4max tab reread a
 * parent's history every 5 s for a receipt held unchanged for days (2026-12-18). The parent's idle flush still checks
 * receipts at once, and a new receipt or any change restarts the checks at the window.
 */
const RECEIPT_CHECK_MAX_MS = 30_000

type ParentWakeDispatchedTrackerOptions = {
  readonly failureRequeueWindowMs: number
  readonly onFailureRequeueWindowElapsed: (sessionID: string, wake: PendingParentWake) => void
  readonly onReceiptCheckDue: (sessionID: string) => void
}

export class ParentWakeDispatchedTracker {
  private dispatchedParentWakes: Map<string, PendingParentWake> = new Map()
  private dispatchedParentWakeTimers: Map<string, ReturnType<typeof setTimeout>> = new Map()
  private readonly runWakes = new Map<string, Set<PendingParentWake>>()
  private readonly runWakeTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly receiptCheckDelays = new Map<string, number>()
  /**
   * By session and part key, when OpenCode had stored a part this process sent, or took over with its receipt. Kept as
   * long as the receipt, or the record of a run it reports, which run recovery settles by the same time.
   */
  private readonly storedTimes = new Map<string, Map<string, { readonly at: number; readonly runIDs: readonly string[] }>>()
  // Sessions whose wake has left the pending queue but is still mid-dispatch
  // (the `await dispatchInternalPrompt(...)` window, which can span the prompt
  // gate's status/message checks plus the dispatch itself). The pending entry is
  // already deleted and the dispatched entry is not yet tracked, so without this
  // marker `hasPendingParentWake` would briefly report "no wake owed" and let the
  // sync poller settle on a stale pre-results turn.
  // Each in-flight dispatch keeps the wake it is sending, so a process that ends mid-dispatch can still say which
  // notices it never delivered.
  private inFlightDispatches: Map<string, PendingParentWake> = new Map()
  private readonly inFlightReceipts = new Map<string, readonly ParentWakeReceipt[]>()
  // Parent sessions whose final child has been marked terminal but whose wake has
  // not yet been queued, because the completion path is still awaiting the child's
  // session teardown (abort with a 10s timeout, plus the tmux callback). During
  // that window the child no longer counts as active and the wake is not yet in any
  // of the maps above, so without this reservation `hasPendingParentWake` would
  // report "no wake owed" and let a parent sync poller settle on a stale turn. A
  // counter (not a set) so concurrent child teardowns for the same parent each hold
  // their own slot and the predicate only clears once every one has queued its wake.
  private notificationPreparations: Map<string, number> = new Map()

  constructor(private readonly options: ParentWakeDispatchedTrackerOptions) {}

  getWakes(): Map<string, PendingParentWake> {
    const wakes = new Map(this.dispatchedParentWakes)
    for (const [sessionID, wake] of this.runWakeEntries()) wakes.set(sessionID, wake)
    return wakes
  }

  getTimers(): Map<string, ReturnType<typeof setTimeout>> {
    return new Map([...this.dispatchedParentWakeTimers, ...this.runWakeTimers])
  }

  *entries(): IterableIterator<readonly [string, PendingParentWake]> {
    yield* this.dispatchedParentWakes
    yield* this.runWakeEntries()
  }

  private *runWakeEntries(): IterableIterator<readonly [string, PendingParentWake]> {
    for (const [sessionID, receipts] of this.runWakes) {
      for (const wake of receipts) yield [sessionID, wake]
    }
  }

  hasRunWakes(sessionID: string): boolean {
    return this.runWakes.has(sessionID)
  }

  hasOldReceipts(sessionID: string): boolean {
    return [...this.runWakes.get(sessionID) ?? []].some((wake) => wake.oldReceipt)
  }

  heldReceipts(sessionID: string): ReadonlySet<PendingParentWake> {
    return new Set(this.runWakes.get(sessionID))
  }

  /** The latest time the part can have been stored, where that is known: OpenCode answers a prompt once it is stored. */
  storedBy(sessionID: string, key: string): number | undefined {
    return this.storedTimes.get(sessionID)?.get(key)?.at
  }

  /** Ends the wait for a reply to what was sent over a day ago, as a restart does: it is followed by no more reminders. */
  ageReceipts(sessionID: string): void {
    for (const wake of this.runWakes.get(sessionID) ?? []) {
      if (wake.oldReceipt || Date.now() - (wake.dispatchedAt ?? Infinity) <= OLD_RESULT_AGE_MS) continue
      if (wake.shouldReply) wake.unconfirmed = true
      wake.oldReceipt = true
      wake.shouldReply = false
    }
  }

  private dropStoredTimes(sessionID: string): void {
    const times = this.storedTimes.get(sessionID)
    if (!times) return
    const held = new Set([...this.runWakes.get(sessionID) ?? []].map(({ dispatchedRunPrompt }) => dispatchedRunPrompt?.key))
    const store = new TaskRunStore()
    for (const [key, { runIDs }] of times) {
      if (!held.has(key) && !runIDs.some((runID) => store.read(sessionID, runID))) times.delete(key)
    }
    if (times.size === 0) this.storedTimes.delete(sessionID)
  }

  /** When the notice itself, not a reminder of it, was first sent, by the receipts held here or kept with its wake. */
  firstSentAt(sessionID: string, notice: string, retained: readonly ParentWakeReceipt[] = []): number | undefined {
    const { key } = identifyRunWakePart(sessionID, notice)
    const held = [...this.runWakes.get(sessionID) ?? []].flatMap(({ dispatchedRunPrompt, dispatchedAt }) =>
      dispatchedRunPrompt?.key === key && dispatchedAt !== undefined ? [dispatchedAt] : [])
    const times = [...held, ...retained.filter(({ part }) => part.key === key).map(({ dispatchedAt }) => dispatchedAt)]
    return times.length > 0 ? Math.min(...times) : undefined
  }

  hasRecentRunReplyDispatch(sessionID: string): boolean {
    const cutoff = Date.now() - this.options.failureRequeueWindowMs
    for (const wake of this.runWakes.get(sessionID) ?? []) {
      if (wake.shouldReply && wake.dispatchedAt !== undefined && wake.dispatchedAt >= cutoff) return true
    }
    return false
  }

  hasWake(sessionID: string): boolean {
    return this.dispatchedParentWakes.has(sessionID) || this.hasRunWakes(sessionID)
  }

  hasRunNotice(sessionID: string, notification: string, key?: string): boolean {
    for (const wake of this.runWakes.get(sessionID) ?? []) {
      if (wake.notifications.includes(notification) && (key === undefined || wake.dispatchedRunPrompt?.key === key)) return true
    }
    return false
  }

  settleRunNotice(sessionID: string, notice: string): void {
    const receipts = this.runWakes.get(sessionID)
    if (receipts) {
      for (const wake of receipts) if (wake.notifications.includes(notice)) receipts.delete(wake)
      this.clearEmptyRunWakes(sessionID, receipts)
    }
    this.dropStoredTimes(sessionID)
  }

  /**
   * `undoPending` is whether the parent has an undo that is not final yet; leave it out when that was not asked. Old
   * receipts are then left alone: a row such an undo cuts is still in the history, and its receipt must outlive it.
   */
  reconcileRunWakes(sessionID: string, history: ParentWakeHistory | undefined, undoPending?: boolean): PendingParentWake[] {
    const receipts = this.runWakes.get(sessionID)
    const retry: PendingParentWake[] = []
    if (!receipts) return retry
    const lost = new Map<string, OldTaskResult>()
    const unconfirmed: { notice: string; stored: boolean }[] = []
    for (const wake of receipts) {
      const part = wake.dispatchedRunPrompt
      if (wake.oldReceipt && undoPending) wake.holdReason = "parent-undo-pending"
      if (!part || history?.receipts?.has(wake) === false) continue
      if (wake.oldReceipt) {
        if (undoPending === undefined) continue
        const state = history ? storedRunNotice(part, history.messages, undefined, this.storedBy(sessionID, part.key)) : undefined
        if (state === "consumed") delete wake.unconfirmed
        if (!history?.complete || undoPending || state === "conflicting" || state === "unidentified" || !settleOldReceipt(sessionID, wake, history, lost, unconfirmed)) {
          wake.holdReason = undoPending ? "parent-undo-pending" : state === "conflicting" ? "stored-notice-conflict"
            : history?.complete ? "stored-notice-identity-unverified" : "receipt-history-incomplete"
        } else receipts.delete(wake)
        continue
      }
      const evidence: { displacedToolReply?: boolean } = {}
      const state = history ? storedRunNotice(part, history.messages, evidence, this.storedBy(sessionID, part.key)) : undefined
      const displaced = evidence.displacedToolReply && terminalRunIDs(part.text).length > 0
      if (state === "consumed" || (!wake.shouldReply && (state === "no-reply" || state === "reply" || state === "failed-reply"))) {
        receipts.delete(wake)
      } else if (wake.shouldReply && history?.complete &&
        (displaced || state === "failed-reply" || (state === "no-reply" && wake.noReplyAdmittedAt !== undefined))) {
        const dispatchedAt = wake.dispatchedAt
        const retainedReplyReceipts = dispatchedAt === undefined ? wake.retainedReplyReceipts : wake.notifications.map((notice) => ({
          notice, part, shouldReply: true, dispatchedAt, storedBy: this.storedBy(sessionID, part.key),
          ...(wake.noReplyAdmittedAt !== undefined ? { admitOnly: true as const } : {}),
        }))
        retry.push({ promptContext: wake.promptContext, notifications: wake.notifications, shouldReply: true,
          keyedNotices: wake.notifications, queuedAt: wake.queuedAt, allowEmptyAssistantTurnRetry: true, retainedReplyReceipts,
          ...((displaced || isRunRecoveryPointer(part.text)) && { displacedNotices: wake.notifications }) })
        receipts.delete(wake)
      } else {
        wake.holdReason = state === "conflicting" ? "stored-notice-conflict" : state === undefined ? "history-unavailable"
          : state === "absent" || state === "unidentified" ? "admission-unconfirmed" : "admitted-awaiting-consumption"
      }
    }
    this.clearEmptyRunWakes(sessionID, receipts)
    this.dropStoredTimes(sessionID)
    if (lost.size > 0) {
      retry.push({ promptContext: {}, notifications: [buildOldResultsNotificationText([...lost.values()])], shouldReply: false })
    }
    if (unconfirmed.length > 0) {
      retry.push({ promptContext: {}, notifications: [buildUnconfirmedNoticesText(unconfirmed)], shouldReply: false })
    }
    return retry
  }

  private clearEmptyRunWakes(sessionID: string, receipts: ReadonlySet<PendingParentWake>): void {
    if (receipts.size === 0) {
      this.runWakes.delete(sessionID)
      this.receiptCheckDelays.delete(sessionID)
      clearTimeout(this.runWakeTimers.get(sessionID))
      this.runWakeTimers.delete(sessionID)
    }
  }

  markReceiptCheckFailed(sessionID: string): void {
    for (const wake of this.runWakes.get(sessionID) ?? []) wake.holdReason = "receipt-reconciliation-failed"
  }

  ensureRunWakeTimer(sessionID: string): void {
    if (!this.hasRunWakes(sessionID) || this.runWakeTimers.has(sessionID)) return
    const timer = setTimeout(() => {
      this.runWakeTimers.delete(sessionID)
      this.options.onReceiptCheckDue(sessionID)
    }, this.receiptCheckDelays.get(sessionID) ?? this.options.failureRequeueWindowMs)
    unrefTimerHandle(timer)
    this.runWakeTimers.set(sessionID, timer)
  }

  /** What a receipt check can change: which receipts are held, and why. */
  receiptState(sessionID: string): string {
    return [...this.runWakes.get(sessionID) ?? []]
      .map((wake) => `${wake.dispatchedRunPrompt?.key ?? ""} ${wake.holdReason ?? ""} ${wake.notifications.length} ${wake.oldReceipt === true}`).join("\n")
  }

  /** Sets the delay before the next receipt check from whether the one that just ran changed anything. */
  noteReceiptCheck(sessionID: string, changed: boolean): void {
    const window = this.options.failureRequeueWindowMs
    if (changed || !this.hasRunWakes(sessionID)) {
      this.receiptCheckDelays.delete(sessionID)
      return
    }
    this.receiptCheckDelays.set(sessionID, Math.min((this.receiptCheckDelays.get(sessionID) ?? window) * 2, Math.max(window, RECEIPT_CHECK_MAX_MS)))
  }

  markInFlight(sessionID: string, wake: PendingParentWake): void {
    this.inFlightDispatches.set(sessionID, wake)
  }

  markInFlightReceipts(sessionID: string, receipts: readonly ParentWakeReceipt[]): void {
    if (receipts.length > 0 && this.hasInFlight(sessionID)) this.inFlightReceipts.set(sessionID, receipts)
  }

  getInFlightReceipts(sessionID: string): readonly ParentWakeReceipt[] {
    return this.inFlightReceipts.get(sessionID) ?? []
  }

  clearInFlight(sessionID: string): void {
    this.inFlightDispatches.delete(sessionID)
    this.inFlightReceipts.delete(sessionID)
  }

  hasInFlight(sessionID: string): boolean {
    return this.inFlightDispatches.has(sessionID)
  }

  reserveNotificationPreparation(sessionID: string): void {
    this.notificationPreparations.set(sessionID, (this.notificationPreparations.get(sessionID) ?? 0) + 1)
  }

  releaseNotificationPreparation(sessionID: string): void {
    const count = this.notificationPreparations.get(sessionID)
    if (count === undefined) {
      return
    }
    if (count <= 1) {
      this.notificationPreparations.delete(sessionID)
    } else {
      this.notificationPreparations.set(sessionID, count - 1)
    }
  }

  hasNotificationPreparation(sessionID: string): boolean {
    return (this.notificationPreparations.get(sessionID) ?? 0) > 0
  }

  getInFlightWakes(): ReadonlyMap<string, PendingParentWake> {
    return this.inFlightDispatches
  }

  notificationPreparationSessions(): string[] {
    return [...this.notificationPreparations.keys()]
  }

  getWake(sessionID: string): PendingParentWake | undefined {
    return this.dispatchedParentWakes.get(sessionID)
  }

  clearWake(sessionID: string): void {
    this.clearWakeTimer(sessionID)
    this.dispatchedParentWakes.delete(sessionID)
  }

  clearWakeTimer(sessionID: string): void {
    const timer = this.dispatchedParentWakeTimers.get(sessionID)
    if (timer) {
      clearTimeout(timer)
      this.dispatchedParentWakeTimers.delete(sessionID)
    }
  }

  trackWake(sessionID: string, wake: PendingParentWake, dispatchedAt: number, storedBy?: number): void {
    const dispatchedWake = cloneParentWake(wake)
    dispatchedWake.dispatchedAt = dispatchedAt
    if (dispatchedWake.dispatchedRunPrompt) {
      const { key } = dispatchedWake.dispatchedRunPrompt
      const times = this.storedTimes.get(sessionID) ?? new Map<string, { readonly at: number; readonly runIDs: readonly string[] }>()
      if (storedBy === undefined) times.delete(key)
      else {
        this.storedTimes.set(sessionID, times.set(key, { at: Math.max(storedBy, times.get(key)?.at ?? storedBy),
          runIDs: dispatchedWake.notifications.flatMap(terminalRunIDs) }))
      }
      const receipts = this.runWakes.get(sessionID) ?? new Set<PendingParentWake>()
      receipts.add(dispatchedWake)
      this.runWakes.set(sessionID, receipts)
      // A new receipt is checked within the window again, not after a back-off the older ones earned.
      if (this.receiptCheckDelays.delete(sessionID)) {
        clearTimeout(this.runWakeTimers.get(sessionID))
        this.runWakeTimers.delete(sessionID)
      }
      this.ensureRunWakeTimer(sessionID)
      return
    }
    this.clearWake(sessionID)
    this.dispatchedParentWakes.set(sessionID, dispatchedWake)
    this.scheduleFailureWindowTimer(sessionID)
  }

  refreshWakeTimer(sessionID: string): void {
    if (!this.dispatchedParentWakes.has(sessionID)) {
      return
    }
    this.scheduleFailureWindowTimer(sessionID)
  }

  private scheduleFailureWindowTimer(sessionID: string): void {
    const existingTimer = this.dispatchedParentWakeTimers.get(sessionID)
    if (existingTimer) {
      clearTimeout(existingTimer)
    }
    const timer = setTimeout(() => {
      this.dispatchedParentWakeTimers.delete(sessionID)
      const wake = this.dispatchedParentWakes.get(sessionID)
      if (!wake) {
        return
      }
      this.options.onFailureRequeueWindowElapsed(sessionID, cloneParentWake(wake))
    }, this.options.failureRequeueWindowMs)
    unrefTimerHandle(timer)
    this.dispatchedParentWakeTimers.set(sessionID, timer)
  }

  shutdown(): void {
    for (const timer of this.runWakeTimers.values()) clearTimeout(timer)
    this.runWakeTimers.clear()
    this.receiptCheckDelays.clear()
    this.runWakes.clear()
    this.storedTimes.clear()
    for (const timer of this.dispatchedParentWakeTimers.values()) {
      clearTimeout(timer)
    }
    this.dispatchedParentWakeTimers.clear()
    this.dispatchedParentWakes.clear()
    this.inFlightDispatches.clear()
    this.inFlightReceipts.clear()
    this.notificationPreparations.clear()
  }
}

/**
 * Ends the tracking of an old receipt. Its run's record, where there is one, stays with run recovery, which delivers or
 * settles it. Without a record this decides: a result the parent may not have seen is added to `lost`, to be listed once.
 * What the parent has, but nothing shows it read, is added to `unconfirmed` when the receipt turned old here.
 * False when the notice names no run to look for.
 */
function settleOldReceipt(sessionID: string, wake: PendingParentWake, history: ParentWakeHistory, lost: Map<string, OldTaskResult>,
  unconfirmed: { notice: string; stored: boolean }[]): boolean {
  const store = new TaskRunStore()
  const runs = wake.notifications.flatMap((notice) => terminalRunIDs(notice).map((runID) => ({ runID, notice })))
  if (runs.length === 0) return settleOldNotice(sessionID, wake, history, unconfirmed)
  for (const { runID, notice } of runs) {
    const standing = oldResultStanding(sessionID, runID, history, notice)
    if (wake.unconfirmed && standing === "visible") addUnconfirmed(unconfirmed, notice, true)
    if (store.read(sessionID, runID)) continue
    const task = tasksInNotice(notice).find(({ runId }) => runId === runID)
    if (standing === "unseen" && !task) return false
    if (standing === "unseen" && task) {
      lost.set(runID, { ...task, summary: `${task.summary}, first reported ${new Date(wake.dispatchedAt ?? 0).toISOString()}` })
      continue
    }
    log("[background-agent] Settled an old result without a turn:", { parentSessionID: sessionID, childSessionID: task?.sessionId, runID, reason: standing, record: false })
  }
  return true
}

function addUnconfirmed(list: { notice: string; stored: boolean }[], notice: string, stored: boolean): void {
  if (!list.some((item) => item.notice === notice)) list.push({ notice, stored })
}

/**
 * An old notice that is no background result has no run to look up. One the parent still has is settled. One that was
 * never stored, or that a compaction cut away unread, is given to it once more without a turn. One that was stored and
 * is gone was removed or undone by a person, or nothing tells why, and does not come back.
 */
function settleOldNotice(sessionID: string, wake: PendingParentWake, history: ParentWakeHistory, unconfirmed: { notice: string; stored: boolean }[]): boolean {
  const part = wake.dispatchedRunPrompt
  if (!part || wake.notifications.some((notice) => recoveryPointerRunID(notice) !== undefined)) return false
  const standing = oldNoticeStanding(part.key, history)
  if (standing === "unknown") return false
  const removed = standing === "unseen" && !wake.neverSeen &&
    !history.messages.some((row) => row.parts?.some((item) => item.metadata?.omoParentWake === part.key))
  if ((standing === "unseen" && !removed) || (wake.unconfirmed && standing === "visible")) {
    for (const notice of wake.notifications) addUnconfirmed(unconfirmed, notice, standing === "visible")
  }
  log("[background-agent] Settled an old notice without a turn:", { parentSessionID: sessionID, reason: removed ? "removed" : standing })
  return true
}
