import { log } from "../../shared"
import { isRecord } from "../../shared/record-type-guard"
import { TaskRunStore } from "../running-jobs/task-run-store"
import { buildOldResultsNotificationText, tasksInNotice, type OldTaskResult } from "./background-task-notification-template"
import type { NoticeSightings } from "./notice-sightings"
import { oldNoticeStanding, oldResultStanding } from "./old-result-standing"
import { cloneParentWake, type PendingParentWake } from "./parent-wake-dedupe"
import { noticesBeforeStop } from "./parent-wake-person-stop"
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
  readonly onLetGo?: (sessionID: string, notices: readonly string[]) => void
  /** An undo took the message with these notices back, and nothing holds them any more. */
  readonly onTakenBack?: (sessionID: string, notices: readonly string[]) => void
  readonly onWakeGone?: (sessionID: string) => void
  readonly sightings?: NoticeSightings
}

export class ParentWakeDispatchedTracker {
  private dispatchedParentWakes: Map<string, PendingParentWake> = new Map()
  private dispatchedParentWakeTimers: Map<string, ReturnType<typeof setTimeout>> = new Map()
  private readonly runWakes = new Map<string, Set<PendingParentWake>>()
  private readonly runWakeTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly receiptCheckDelays = new Map<string, number>()
  /** By session, the message that holds each notice whose receipt is open, by the notice's key; `removed` when an undo took it back. */
  private readonly storedIn = new Map<string, Map<string, { readonly messageID: string; removed?: true }>>()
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
    if (!receipts) return
    for (const wake of receipts) if (wake.notifications.includes(notice)) receipts.delete(wake)
    this.clearEmptyRunWakes(sessionID, receipts)
  }

  /**
   * `undoPending` is whether the parent has an undo that is not final yet; leave it out when that was not asked. Old
   * receipts are then left alone: a row such an undo cuts is still in the history, and its receipt must outlive it.
   * `stoppedAt` is when a person ended the last turn. What is stored from before that gets no reminder, so its receipt is
   * done with: the model reads it with the next message, and the run's own record follows a result until then.
   */
  reconcileRunWakes(sessionID: string, history: ParentWakeHistory | undefined, undoPending?: boolean, stoppedAt?: number): PendingParentWake[] {
    const receipts = this.runWakes.get(sessionID)
    const retry: PendingParentWake[] = []
    if (!receipts) return retry
    const lost = new Map<string, OldTaskResult>()
    for (const wake of receipts) {
      const part = wake.dispatchedRunPrompt
      if (wake.oldReceipt && undoPending) wake.holdReason = "parent-undo-pending"
      if (!part || history?.receipts?.has(wake) === false) continue
      if (wake.oldReceipt) {
        if (undoPending === undefined) continue
        const state = history ? storedRunNotice(part, history.messages, undefined, wake.notifications[0]) : undefined
        if (!history?.complete || undoPending || state === "conflicting" || state === "unidentified" || !settleOldReceipt(sessionID, wake, history, lost)) {
          wake.holdReason = undoPending ? "parent-undo-pending" : state === "conflicting" ? "stored-notice-conflict"
            : history?.complete ? "stored-notice-identity-unverified" : "receipt-history-incomplete"
        } else receipts.delete(wake)
        continue
      }
      const evidence: { displacedToolReply?: boolean } = {}
      const state = history ? storedRunNotice(part, history.messages, evidence, wake.notifications[0], this.options.sightings) : undefined
      const displaced = evidence.displacedToolReply && !isRunRecoveryPointer(part.text) &&
        wake.notifications.some((notice) => terminalRunIDs(notice).length > 0)
      const isStored = state === "no-reply" || state === "reply" || state === "failed-reply"
      const isFromBeforeStop = stoppedAt !== undefined && noticesBeforeStop(wake, stoppedAt).length === wake.notifications.length
      if (isStored && (!wake.shouldReply || isFromBeforeStop)) {
        receipts.delete(wake)
        this.options.onLetGo?.(sessionID, wake.notifications)
      } else if (state === "consumed") {
        receipts.delete(wake)
      } else if (wake.shouldReply && history?.complete &&
        (displaced || state === "failed-reply" || (state === "no-reply" && wake.noReplyAdmittedAt !== undefined))) {
        const dispatchedAt = wake.dispatchedAt
        const retainedReplyReceipts = dispatchedAt === undefined ? wake.retainedReplyReceipts : wake.notifications.map((notice) => ({
          notice, part, shouldReply: true, dispatchedAt,
          ...(wake.noReplyAdmittedAt !== undefined ? { admitOnly: true as const } : {}),
        }))
        retry.push({ promptContext: wake.promptContext, notifications: wake.notifications, shouldReply: true,
          keyedNotices: wake.notifications, queuedAt: wake.queuedAt, arrivedAt: wake.arrivedAt, allowEmptyAssistantTurnRetry: true, retainedReplyReceipts,
          ...((displaced || isRunRecoveryPointer(part.text)) && { displacedNotices: wake.notifications }) })
        receipts.delete(wake)
      } else {
        wake.holdReason = state === "conflicting" ? "stored-notice-conflict" : state === undefined ? "history-unavailable"
          : state === "absent" || state === "unidentified" ? "admission-unconfirmed" : "admitted-awaiting-consumption"
      }
    }
    this.clearEmptyRunWakes(sessionID, receipts)
    if (lost.size > 0) {
      retry.push({ promptContext: {}, notifications: [buildOldResultsNotificationText([...lost.values()])], shouldReply: false })
    }
    return retry
  }

  /** A part stored in a parent. Its event can come before the send returns, and so before there is a receipt. */
  observeStoredPart(sessionID: string, part: unknown): void {
    if (!this.hasRunWakes(sessionID) && !this.hasInFlight(sessionID)) return
    if (!isRecord(part) || typeof part.messageID !== "string" || !isRecord(part.metadata) || typeof part.metadata.omoParentWake !== "string") return
    const stored = this.storedIn.get(sessionID) ?? new Map<string, { readonly messageID: string }>()
    stored.set(part.metadata.omoParentWake, { messageID: part.messageID })
    this.storedIn.set(sessionID, stored)
  }

  /**
   * An undo took this message back. No later check can find the notices it held, so their receipts would stay open and
   * hold up everything else the parent is owed. A result goes back to its run's record, which sends it again. One whose
   * send has not returned yet gets no receipt then.
   */
  settleRemovedMessage(sessionID: string, messageID: string): void {
    for (const stored of this.storedIn.get(sessionID)?.values() ?? []) if (stored.messageID === messageID) stored.removed = true
    const receipts = this.runWakes.get(sessionID)
    if (!receipts) return
    const takenBack = [...receipts].filter((wake) => this.wasRemoved(sessionID, wake))
    if (takenBack.length === 0) return
    for (const wake of takenBack) receipts.delete(wake)
    this.clearEmptyRunWakes(sessionID, receipts)
    this.options.onTakenBack?.(sessionID, takenBack.flatMap(({ notifications }) => notifications))
  }

  private wasRemoved(sessionID: string, { dispatchedRunPrompt }: PendingParentWake): boolean {
    return dispatchedRunPrompt !== undefined && this.storedIn.get(sessionID)?.get(dispatchedRunPrompt.key)?.removed === true
  }

  private clearEmptyRunWakes(sessionID: string, receipts: ReadonlySet<PendingParentWake>): void {
    if (receipts.size === 0) {
      this.storedIn.delete(sessionID)
      this.runWakes.delete(sessionID)
      this.receiptCheckDelays.delete(sessionID)
      clearTimeout(this.runWakeTimers.get(sessionID))
      this.runWakeTimers.delete(sessionID)
      this.options.onWakeGone?.(sessionID)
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
      .map((wake) => `${wake.dispatchedRunPrompt?.key ?? ""} ${wake.holdReason ?? ""} ${wake.notifications.length}`).join("\n")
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
    // What was removed before this send says nothing about it.
    for (const [key, { removed }] of this.storedIn.get(sessionID) ?? []) if (removed) this.storedIn.get(sessionID)?.delete(key)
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
    this.options.onWakeGone?.(sessionID)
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
      this.options.onWakeGone?.(sessionID)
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
    if (this.dispatchedParentWakes.delete(sessionID)) this.options.onWakeGone?.(sessionID)
  }

  clearWakeTimer(sessionID: string): void {
    const timer = this.dispatchedParentWakeTimers.get(sessionID)
    if (timer) {
      clearTimeout(timer)
      this.dispatchedParentWakeTimers.delete(sessionID)
    }
  }

  trackWake(sessionID: string, wake: PendingParentWake, dispatchedAt: number): void {
    const dispatchedWake = cloneParentWake(wake)
    dispatchedWake.dispatchedAt = dispatchedAt
    if (dispatchedWake.dispatchedRunPrompt) {
      if (this.wasRemoved(sessionID, dispatchedWake)) {
        this.options.onTakenBack?.(sessionID, dispatchedWake.notifications)
        return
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
    this.storedIn.clear()
    this.runWakes.clear()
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
 * False when the notice names no run to look for.
 */
function settleOldReceipt(sessionID: string, wake: PendingParentWake, history: ParentWakeHistory, lost: Map<string, OldTaskResult>): boolean {
  const store = new TaskRunStore()
  const runs = wake.notifications.flatMap((notice) => terminalRunIDs(notice).map((runID) => ({ runID, notice })))
  if (runs.length === 0) return settleOldNotice(sessionID, wake, history)
  for (const { runID, notice } of runs) {
    if (store.read(sessionID, runID)) continue
    const task = tasksInNotice(notice).find(({ runId }) => runId === runID)
    const standing = oldResultStanding(sessionID, runID, history, notice)
    // The run's record may have gone while the parent was read back to that run only.
    if (standing === "unseen" && (!task || !history.fromStart)) return false
    if (standing === "unseen" && task) {
      lost.set(runID, { ...task, at: wake.dispatchedAt })
      continue
    }
    log("[background-agent] Settled an old result without a turn:", { parentSessionID: sessionID, childSessionID: task?.sessionId, runID, reason: standing, record: false })
  }
  return true
}

/** An old notice that is no background result has no run to look up. It is settled once its parent has it, and held while that is unproven. */
function settleOldNotice(sessionID: string, wake: PendingParentWake, history: ParentWakeHistory): boolean {
  const part = wake.dispatchedRunPrompt
  if (!part || wake.notifications.some((notice) => recoveryPointerRunID(notice) !== undefined)) return false
  const standing = oldNoticeStanding(part.key, wake.notifications[0] ?? "", history)
  if (standing !== "visible" && standing !== "read") return false
  log("[background-agent] Settled an old notice without a turn:", { parentSessionID: sessionID, reason: standing })
  return true
}
