import { log } from "../../shared"
import { settleAfterSessionIdle } from "../../hooks/shared/session-idle-settle"
import type { ParentWakePromptContext, PendingParentWake } from "./parent-wake-dedupe"
import { ParentWakeDispatchedTracker } from "./parent-wake-dispatched-tracker"
import { ParentWakeFlushRunner } from "./parent-wake-flush-runner"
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

export type UndeliveredParentWake = { sessionID: string; notifications: string[]; queuedAt?: number }

export class ParentWakeNotifier {
  private readonly pendingQueue: ParentWakePendingQueue
  private readonly dispatchedTracker: ParentWakeDispatchedTracker
  private readonly sessionInspector: ParentWakeSessionInspector
  private readonly flushRunner: ParentWakeFlushRunner
  private readonly onPendingWakeRequeued?: (sessionID: string) => void
  private closed = false

  constructor(deps: ParentWakeNotifierDeps, options: ParentWakeNotifierOptions) {
    this.onPendingWakeRequeued = deps.onPendingWakeRequeued
    this.pendingQueue = new ParentWakePendingQueue({
      pendingRetryMs: options.pendingRetryMs,
      enqueueNotificationForParent: deps.enqueueNotificationForParent,
    })
    this.dispatchedTracker = new ParentWakeDispatchedTracker({
      failureRequeueWindowMs: options.failureRequeueWindowMs,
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
    this.flushRunner = new ParentWakeFlushRunner({
      notifierDeps: deps,
      pendingQueue: this.pendingQueue,
      dispatchedTracker: this.dispatchedTracker,
      sessionInspector: this.sessionInspector,
      isOpen: () => !this.closed,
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
    yield* this.dispatchedTracker.getWakes()
  }

  *undeliveredWakeSessions(): IterableIterator<string> {
    for (const [sessionID] of this.wakeEntries()) yield sessionID
  }

  /**
   * Every session this process still owes a wake: reserved, queued, scheduled, mid-dispatch, or dispatched and not
   * yet answered, with the notices that wake carries once they exist. The running-jobs ledger records these, so a
   * process that ends before the parent's turn has read them leaves them for the next process to deliver again.
   */
  listUndeliveredWakes(): UndeliveredParentWake[] {
    const owed = new Map<string, UndeliveredParentWake>()
    const add = (sessionID: string, wake?: PendingParentWake): void => {
      const entry = owed.get(sessionID) ?? { sessionID, notifications: [] }
      if (wake) {
        for (const notification of wake.notifications) {
          if (!entry.notifications.includes(notification)) entry.notifications.push(notification)
        }
        if (wake.queuedAt !== undefined) entry.queuedAt = Math.min(entry.queuedAt ?? wake.queuedAt, wake.queuedAt)
      }
      owed.set(sessionID, entry)
    }
    for (const [sessionID, wake] of this.wakeEntries()) add(sessionID, wake)
    return [...owed.values()]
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
  ): void {
    if (this.closed) return
    this.pendingQueue.queueWake(sessionID, notification, promptContext, shouldReply)
    this.schedulePendingParentWakeFlush(sessionID, delayMs)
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
    this.onPendingWakeRequeued?.(sessionID)
  }

  private async shouldDeferParentWakeForSessionHistory(
    sessionID: string,
    wake: PendingParentWake,
  ): Promise<ToolWaitDeferralDecision> {
    return this.sessionInspector.shouldDeferForHistory(sessionID, wake)
  }
}
