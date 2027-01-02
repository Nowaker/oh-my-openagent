import { personStoppedAt } from "../../hooks/shared/last-turn-messages"
import { log } from "../../shared"
import { settleAfterSessionIdle } from "../../hooks/shared/session-idle-settle"
import type { ParentWakeReceipt } from "../running-jobs/types"
import { noticeWantsReply, type ParentWakePromptContext, type PendingParentWake } from "./parent-wake-dedupe"
import { ParentWakeDispatchedTracker } from "./parent-wake-dispatched-tracker"
import { ParentWakeFlushRunner } from "./parent-wake-flush-runner"
import { OLD_RESULT_AGE_MS } from "./constants"
import { NoticeSightings } from "./notice-sightings"
import { UnchangedHistory } from "./parent-wake-history-changes"
import { ParentReceiptHistory } from "./parent-receipt-history"
import { ParentWakePendingQueue } from "./parent-wake-pending-queue"
import type { ToolWaitDeferralDecision } from "./parent-wake-session-history"
import { ParentWakeSessionInspector } from "./parent-wake-session-inspector"
import type { ParentWakeNotifierDeps, ParentWakeNotifierOptions } from "./parent-wake-notifier-types"
import {
  handleDispatchedParentWakeWindowElapsed,
  logParentWakeWindowRecoveryError,
  rescheduleParentWakeWindowRecoveryAfterError,
} from "./parent-wake-window-recovery"

export type { ParentWakePromptContext, PendingParentWake } from "./parent-wake-dedupe"

export type UndeliveredParentWake = { sessionID: string; notifications: string[]; queuedAt?: number; holdReason?: string;
  holds?: Array<{ readonly notice: string; readonly reason: string; readonly receiptKey?: string }>;
  receipts?: ParentWakeReceipt[] }

export class ParentWakeNotifier {
  private readonly pendingQueue: ParentWakePendingQueue
  private readonly dispatchedTracker: ParentWakeDispatchedTracker
  private readonly sessionInspector: ParentWakeSessionInspector
  private readonly receiptHistory: ParentReceiptHistory
  private readonly flushRunner: ParentWakeFlushRunner
  private readonly onPendingWakeRequeued?: (sessionID: string) => void
  private readonly receiptChecks = new Map<string, Promise<void>>()
  private readonly unchangedHistory?: UnchangedHistory
  private closed = false

  constructor(deps: ParentWakeNotifierDeps, options: ParentWakeNotifierOptions) {
    this.onPendingWakeRequeued = deps.onPendingWakeRequeued
    this.unchangedHistory = deps.historyChanges && new UnchangedHistory(deps.historyChanges)
    this.pendingQueue = new ParentWakePendingQueue({
      pendingRetryMs: options.pendingRetryMs,
      enqueueNotificationForParent: deps.enqueueNotificationForParent,
      ...(deps.onWakeGone ? { onWakeGone: deps.onWakeGone } : {}),
    })
    const sightings = deps.sightings ?? new NoticeSightings()
    this.dispatchedTracker = new ParentWakeDispatchedTracker({
      sightings,
      ...(deps.onLetGo ? { onLetGo: deps.onLetGo } : {}),
      ...(deps.onTakenBack ? { onTakenBack: deps.onTakenBack } : {}),
      ...(deps.onWakeGone ? { onWakeGone: deps.onWakeGone } : {}),
      failureRequeueWindowMs: options.failureRequeueWindowMs,
      onReceiptCheckDue: (sessionID) => {
        void this.recheckReceipts(sessionID).finally(() => {
          if (!this.closed) deps.onScheduledFlushSettled?.(sessionID)
        }).catch((error: unknown) => logParentWakeWindowRecoveryError(sessionID, error))
      },
      onFailureRequeueWindowElapsed: (sessionID, wake) => {
        if (this.closed) return
        void handleDispatchedParentWakeWindowElapsed({
          sessionID,
          wake,
          dispatchedTracker: this.dispatchedTracker,
          sessionInspector: this.sessionInspector,
          requeueWake: (latestWake) => this.requeueWake(sessionID, latestWake),
          scheduleFlush: () => this.schedulePendingParentWakeFlush(sessionID),
        }).catch((error: unknown) => {
          logParentWakeWindowRecoveryError(sessionID, error)
          if (!this.closed) rescheduleParentWakeWindowRecoveryAfterError(sessionID, wake, this.dispatchedTracker)
        })
      },
    })
    this.sessionInspector = new ParentWakeSessionInspector(deps.client, {
      directory: deps.directory,
      acceptedMessageSkewMs: options.acceptedMessageSkewMs,
      toolCallDeferMaxMs: options.toolCallDeferMaxMs,
      userMessageInProgressWindowMs: options.userMessageInProgressWindowMs,
      parentSessionActivityInProgressWindowMs: options.parentSessionActivityInProgressWindowMs,
    })
    this.receiptHistory = new ParentReceiptHistory({ dispatchedTracker: this.dispatchedTracker,
      sessionInspector: this.sessionInspector })
    this.flushRunner = new ParentWakeFlushRunner({
      notifierDeps: deps,
      pendingQueue: this.pendingQueue,
      dispatchedTracker: this.dispatchedTracker,
      sessionInspector: this.sessionInspector,
      receiptHistory: this.receiptHistory,
      sightings,
      reconcileReceipts: (sessionID) => this.reconcileReceipts(sessionID),
      isOpen: () => !this.closed,
      retryMs: options.pendingRetryMs,
      toolCallDeferMaxMs: options.toolCallDeferMaxMs,
      ...(options.busyParentWakeDelayMs !== undefined ? { busyParentWakeDelayMs: options.busyParentWakeDelayMs } : {}),
    })
  }

  getPendingParentWakes(): Map<string, PendingParentWake> {
    return this.pendingQueue.getWakes()
  }

  getPendingParentWakeTimers(): Map<string, ReturnType<typeof setTimeout>> {
    return this.pendingQueue.getTimers()
  }

  getDispatchedParentWakes(): Map<string, PendingParentWake> {
    return this.dispatchedTracker.getWakes()
  }

  hasDispatchedParentWake(sessionID: string): boolean {
    return this.dispatchedTracker.hasWake(sessionID)
  }

  hasRunReceipts(sessionID: string): boolean {
    return this.dispatchedTracker.hasRunWakes(sessionID)
  }

  hasRecentRunReplyDispatch(sessionID: string): boolean {
    return this.dispatchedTracker.hasRecentRunReplyDispatch(sessionID)
  }

  /** The timer's check: a history that has not changed since the last complete read cannot settle a receipt. */
  private recheckReceipts(sessionID: string): Promise<void> {
    if (this.closed || !this.unchangedHistory?.isUnchanged(sessionID, this.dispatchedTracker.receiptState(sessionID))) {
      return this.reconcileReceipts(sessionID)
    }
    this.dispatchedTracker.noteReceiptCheck(sessionID, false)
    this.dispatchedTracker.ensureRunWakeTimer(sessionID)
    return Promise.resolve()
  }

  private reconcileReceipts(sessionID: string): Promise<void> {
    if (this.closed || !this.hasRunReceipts(sessionID)) return Promise.resolve()
    const current = this.receiptChecks.get(sessionID)
    if (current) return current
    const before = this.dispatchedTracker.receiptState(sessionID)
    let retried = false
    const revision = this.unchangedHistory?.beforeRead(sessionID)
    const undoIsPending = async () => this.dispatchedTracker.hasOldReceipts(sessionID) && await this.sessionInspector.hasPendingUndo(sessionID)
    const pass = undoIsPending().then((pending) => this.receiptHistory.readForReceipts(sessionID, pending)).then(async (messages) => {
      const undoPending = await undoIsPending()
      if (this.closed) return
      retried = this.acceptReceiptRetries(sessionID, messages, undoPending)
      const state = this.dispatchedTracker.receiptState(sessionID)
      if (revision !== undefined && messages?.complete && state === before) this.unchangedHistory?.checked(sessionID, revision, state)
    }).catch((error: unknown) => {
      this.dispatchedTracker.markReceiptCheckFailed(sessionID)
      logParentWakeWindowRecoveryError(sessionID, error)
    }).finally(() => {
      this.receiptChecks.delete(sessionID)
      if (this.closed) return
      if (!this.hasRunReceipts(sessionID) && !this.pendingQueue.hasWake(sessionID)) this.receiptHistory.forget(sessionID)
      this.dispatchedTracker.noteReceiptCheck(sessionID, retried || this.dispatchedTracker.receiptState(sessionID) !== before)
      this.dispatchedTracker.ensureRunWakeTimer(sessionID)
    })
    this.receiptChecks.set(sessionID, pass)
    return pass
  }

  private acceptReceiptRetries(sessionID: string, messages: Awaited<ReturnType<ParentWakeSessionInspector["loadMessages"]>>, undoPending: boolean): boolean {
    const retries = this.dispatchedTracker.reconcileRunWakes(sessionID, messages, undoPending,
      messages && personStoppedAt(sessionID, messages.messages))
    for (const wake of retries) {
      this.receiptHistory.allowLook(sessionID, wake)
      this.requeueWake(sessionID, wake)
      this.schedulePendingParentWakeFlush(sessionID)
    }
    return retries.length > 0
  }

  getLegacyDispatchedParentWake(sessionID: string): PendingParentWake | undefined {
    return this.dispatchedTracker.getWake(sessionID)
  }

  getDispatchedParentWakeTimers(): Map<string, ReturnType<typeof setTimeout>> {
    return this.dispatchedTracker.getTimers()
  }

  hasInFlightParentWakeDispatch(sessionID: string): boolean {
    return this.dispatchedTracker.hasInFlight(sessionID)
  }

  reserveNotificationPreparation(sessionID: string): void {
    if (this.closed) return
    this.dispatchedTracker.reserveNotificationPreparation(sessionID)
  }

  releaseNotificationPreparation(sessionID: string): void {
    this.dispatchedTracker.releaseNotificationPreparation(sessionID)
  }

  hasNotificationPreparation(sessionID: string): boolean {
    return this.dispatchedTracker.hasNotificationPreparation(sessionID)
  }

  private *wakeEntries(): IterableIterator<readonly [string, PendingParentWake?]> {
    for (const sessionID of this.dispatchedTracker.notificationPreparationSessions()) yield [sessionID]
    yield* this.pendingQueue.getWakes()
    for (const sessionID of this.pendingQueue.getTimers().keys()) yield [sessionID]
    yield* this.dispatchedTracker.getInFlightWakes()
    yield* this.dispatchedTracker.entries()
  }

  *undeliveredWakeSessions(): IterableIterator<string> {
    for (const [sessionID] of this.wakeEntries()) yield sessionID
  }

  /**
   * The engine refused this session's wake twice in a row because the session lives on another machine; it may still
   * come back. Once is not enough: the retry comes a second later, by when the running-jobs ledger has the notice.
   */
  livesElsewhere(sessionID: string): boolean {
    return this.flushRunner.heldRepeatedly(sessionID, "execution-home-elsewhere")
  }

  /**
   * Every session this process still owes a wake: reserved, queued, scheduled, mid-dispatch, or dispatched and not
   * yet answered, with the notices that wake carries once they exist. The running-jobs ledger records these, so a
   * process that ends before the parent's turn has read them leaves them for the next process to deliver again.
   */
  listUndeliveredWakes(startupHolds: readonly UndeliveredParentWake[] = []): UndeliveredParentWake[] {
    const owed = new Map<string, UndeliveredParentWake>()
    const add = (sessionID: string, wake?: PendingParentWake): void => {
      const entry = owed.get(sessionID) ?? { sessionID, notifications: [] }
      const holdReason = wake?.holdReason ?? this.flushRunner.holdReason(sessionID)
      if (holdReason && !entry.holdReason) entry.holdReason = holdReason
      if (wake) {
        for (const notification of wake.notifications) {
          if (!entry.notifications.includes(notification)) entry.notifications.push(notification)
          const reason = wake.holdReason ?? this.flushRunner.noticeHoldReason(sessionID, notification) ?? holdReason
          const receiptKey = wake.dispatchedRunPrompt?.key
          for (const receipt of wake.retainedReplyReceipts ?? []) {
            if (receipt.notice === notification) addReceipt(entry, receipt)
          }
          if (wake.dispatchedRunPrompt && wake.dispatchedAt !== undefined) {
            const pending = this.pendingQueue.getWakes().get(sessionID)
            const shouldReply = wake.shouldReply || (pending !== undefined && noticeWantsReply(pending, notification) && pending.admittedNotifications?.includes(notification) === true)
            addReceipt(entry, { notice: notification, part: wake.dispatchedRunPrompt, shouldReply, dispatchedAt: wake.dispatchedAt,
              ...(shouldReply && (!wake.shouldReply || wake.noReplyAdmittedAt !== undefined) ? { admitOnly: true } : {}) })
          }
          if (reason && !entry.holds?.some((hold) => hold.notice === notification && hold.reason === reason && hold.receiptKey === receiptKey)) {
            (entry.holds ??= []).push({ notice: notification, reason, ...(receiptKey ? { receiptKey } : {}) })
          }
        }
        if (wake.queuedAt !== undefined) entry.queuedAt = Math.min(entry.queuedAt ?? wake.queuedAt, wake.queuedAt)
      }
      owed.set(sessionID, entry)
    }
    for (const [sessionID, wake] of this.wakeEntries()) add(sessionID, wake)
    for (const entry of owed.values()) {
      for (const receipt of this.dispatchedTracker.getInFlightReceipts(entry.sessionID)) {
        addReceipt(entry, receipt)
      }
    }
    for (const hold of startupHolds) {
      const entry = owed.get(hold.sessionID)
      if (!entry) {
        owed.set(hold.sessionID, { ...hold, notifications: [...hold.notifications], holds: [...(hold.holds ?? [])] })
        continue
      }
      entry.notifications = [...new Set([...entry.notifications, ...hold.notifications])]
      entry.holdReason ??= hold.holdReason
      if (hold.queuedAt !== undefined) entry.queuedAt = Math.min(entry.queuedAt ?? hold.queuedAt, hold.queuedAt)
      entry.holds = [...(entry.holds ?? []), ...(hold.holds ?? [])]
    }
    return [...owed.values()]
  }

  restoreReceipt(sessionID: string, receipt: ParentWakeReceipt): void {
    if (this.closed) return
    // A notice sent over a day ago is no longer followed by a reminder, which would wake the parent.
    const old = Date.now() - receipt.dispatchedAt > OLD_RESULT_AGE_MS
    this.dispatchedTracker.trackWake(sessionID, { promptContext: {}, notifications: [receipt.notice],
      shouldReply: receipt.shouldReply && !old, ...(old ? { oldReceipt: true as const } : {}), dispatchedRunPrompt: receipt.part, holdReason: "admission-unconfirmed",
      ...(receipt.admitOnly ? { noReplyAdmittedAt: receipt.dispatchedAt } : {}),
      queuedAt: receipt.dispatchedAt, arrivedAt: { [receipt.notice]: receipt.dispatchedAt } }, receipt.dispatchedAt)
  }

  settleRunNotice(sessionID: string, notice: string): void {
    this.dispatchedTracker.settleRunNotice(sessionID, notice)
  }

  observeStoredPart(sessionID: string, part: unknown): void {
    this.dispatchedTracker.observeStoredPart(sessionID, part)
  }

  settleRemovedMessage(sessionID: string, messageID: string): void {
    this.dispatchedTracker.settleRemovedMessage(sessionID, messageID)
  }

  recordParentSessionActivity(sessionID: string): void {
    this.sessionInspector.recordActivity(sessionID)
  }

  queuePendingParentWake(
    sessionID: string,
    notification: string,
    promptContext: ParentWakePromptContext,
    shouldReply: boolean,
    delayMs?: number,
    recoverDisplaced?: true,
    arrivedAt?: number,
    sentAgain?: true,
  ): void {
    if (this.closed) return
    this.pendingQueue.queueWake(sessionID, notification, promptContext, shouldReply, recoverDisplaced, arrivedAt, sentAgain)
    this.flushRunner.resetHeldRetry(sessionID)
    this.schedulePendingParentWakeFlush(sessionID, delayMs)
  }

  /** Whether this process still follows the notice: queued, being sent, or sent and not confirmed yet. */
  followsNotice(sessionID: string, notice: string): boolean {
    for (const [owner, wake] of this.wakeEntries()) if (owner === sessionID && wake?.notifications.includes(notice)) return true
    return false
  }

  async flushPendingParentWake(sessionID: string): Promise<void> {
    await this.flushRunner.flushPendingParentWake(sessionID)
  }

  clearDispatchedParentWake(sessionID: string): void {
    this.dispatchedTracker.clearWake(sessionID)
  }

  async requeueDispatchedParentWake(sessionID: string, reason: string): Promise<boolean> {
    if (this.closed) return false
    const wake = this.dispatchedTracker.getWake(sessionID)
    if (!wake) {
      return false
    }

    this.dispatchedTracker.clearWakeTimer(sessionID)
    let consumed: boolean
    try {
      await settleAfterSessionIdle()
      if (this.closed || this.dispatchedTracker.getWake(sessionID) !== wake) return false
      consumed = await this.sessionInspector.hasAssistantOrToolOutputAfterDispatchedWake(sessionID, wake)
    } catch (error) {
      if (!this.closed && this.dispatchedTracker.getWake(sessionID) === wake) this.dispatchedTracker.refreshWakeTimer(sessionID)
      throw error
    }
    if (this.closed || this.dispatchedTracker.getWake(sessionID) !== wake) return false
    if (consumed) {
      this.clearDispatchedParentWake(sessionID)
      log("[background-agent] Ignored late parent wake failure after assistant output:", {
        sessionID,
        reason,
      })
      return false
    }

    this.dispatchedTracker.clearWake(sessionID)
    this.requeueWake(sessionID, wake)
    this.schedulePendingParentWakeFlush(sessionID)
    log("[background-agent] Requeued dispatched parent wake after prompt failure:", {
      sessionID,
      reason,
    })
    return true
  }

  requeueDispatchedParentWakeAfterEmptyAssistantTurn(sessionID: string): boolean {
    if (this.closed) return false
    const wake = this.dispatchedTracker.getWake(sessionID)
    if (!wake) {
      return false
    }

    this.dispatchedTracker.clearWake(sessionID)
    wake.allowEmptyAssistantTurnRetry = true
    this.requeueWake(sessionID, wake)
    this.schedulePendingParentWakeFlush(sessionID, 0)
    log("[background-agent] Requeued dispatched parent wake after empty assistant turn:", { sessionID })
    return true
  }

  schedulePendingParentWakeFlush(sessionID: string, delayMs?: number): void {
    this.flushRunner.schedulePendingParentWakeFlush(sessionID, delayMs)
  }

  clearPendingParentWakeTimer(sessionID: string): void {
    this.flushRunner.clearPendingParentWakeTimer(sessionID)
  }

  stopDelivery(): void {
    this.closed = true
  }

  shutdown(): void {
    this.stopDelivery()
    this.pendingQueue.shutdown()
    this.dispatchedTracker.shutdown()
    this.sessionInspector.shutdown()
  }

  private requeueWake(sessionID: string, latestWake: PendingParentWake): void {
    if (this.closed) return
    this.pendingQueue.requeueWake(sessionID, latestWake)
    this.flushRunner.resetHeldRetry(sessionID)
    this.onPendingWakeRequeued?.(sessionID)
  }

  private async shouldDeferParentWakeForSessionHistory(
    sessionID: string,
    wake: PendingParentWake,
  ): Promise<ToolWaitDeferralDecision> {
    return this.sessionInspector.shouldDeferForHistory(sessionID, wake)
  }
}

function addReceipt(entry: UndeliveredParentWake, receipt: ParentWakeReceipt): void {
  const receipts = entry.receipts ??= []
  if (!receipts.some(({ part }) => part.key === receipt.part.key)) receipts.push(receipt)
}
