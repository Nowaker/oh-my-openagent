import { log } from "../../shared"
import {
  cloneParentWake,
  mergeParentWakeNotifications,
  resolveParentWakePromptContext,
  silentNoticesOf,
  type ParentWakePromptContext,
  type PendingParentWake,
} from "./parent-wake-dedupe"
import { isRunWakeNotice } from "./parent-wake-run-notice"
import { unrefTimerHandle } from "./parent-wake-timer-handle"

type ParentWakePendingQueueOptions = {
  readonly pendingRetryMs: number
  readonly enqueueNotificationForParent: (
    parentSessionID: string | undefined,
    operation: () => Promise<void>,
  ) => Promise<void>
  readonly onWakeGone?: (sessionID: string) => void
}

export class ParentWakePendingQueue {
  private pendingParentWakes: Map<string, PendingParentWake> = new Map()
  private pendingParentWakeTimers: Map<string, ReturnType<typeof setTimeout>> = new Map()

  constructor(private readonly options: ParentWakePendingQueueOptions) {}

  getWakes(): Map<string, PendingParentWake> {
    return this.pendingParentWakes
  }

  getTimers(): Map<string, ReturnType<typeof setTimeout>> {
    return this.pendingParentWakeTimers
  }

  hasWake(sessionID: string): boolean {
    return this.pendingParentWakes.has(sessionID)
  }

  getWake(sessionID: string): PendingParentWake | undefined {
    return this.pendingParentWakes.get(sessionID)
  }

  deleteWake(sessionID: string): void {
    this.pendingParentWakes.delete(sessionID)
    this.options.onWakeGone?.(sessionID)
  }

  queueWake(
    sessionID: string,
    notification: string,
    promptContext: ParentWakePromptContext,
    shouldReply: boolean,
    recoverDisplaced?: true,
    arrivedAt = Date.now(),
    sentAgain?: true,
  ): void {
    const now = Date.now()
    const resolvedPromptContext = resolveParentWakePromptContext(promptContext)
    const pendingWake = this.pendingParentWakes.get(sessionID)
    if (pendingWake) {
      pendingWake.queuedAt ??= now
      const mergedNotifications = mergeParentWakeNotifications(pendingWake.notifications, notification)
      const notificationsChanged =
        mergedNotifications.length !== pendingWake.notifications.length ||
        mergedNotifications.some((merged, index) => merged !== pendingWake.notifications[index])
      pendingWake.silentNotices = silentNoticesOf(mergedNotifications, [pendingWake, { notifications: [notification], shouldReply }])
      pendingWake.notifications = mergedNotifications
      // The same text again is a new notice, unless it names its run: a task can be paused twice, but ends once.
      if (notificationsChanged || !isRunWakeNotice(notification)) pendingWake.arrivedAt = { ...pendingWake.arrivedAt, [notification]: arrivedAt }
      if (sentAgain) pendingWake.sentAgainAt = now
      pendingWake.promptContext = resolvedPromptContext
      pendingWake.shouldReply = pendingWake.shouldReply || shouldReply
      if (recoverDisplaced) pendingWake.displacedNotices = [...new Set([...(pendingWake.displacedNotices ?? []), notification])]
      if (notificationsChanged) {
        delete pendingWake.noReplyAdmittedAt
        delete pendingWake.noAssistantOutputRetryCount
        delete pendingWake.lostDispatchRetry
      }
      return
    }

    this.pendingParentWakes.set(sessionID, {
      promptContext: resolvedPromptContext,
      notifications: [notification],
      shouldReply,
      queuedAt: now,
      arrivedAt: { [notification]: arrivedAt },
      ...(sentAgain ? { sentAgainAt: now } : {}),
      ...(recoverDisplaced ? { displacedNotices: [notification] } : {}),
    })
  }

  requeueWake(sessionID: string, latestWake: PendingParentWake): void {
    const now = Date.now()
    const pendingWake = this.pendingParentWakes.get(sessionID)
    if (pendingWake) {
      const existingQueuedAt = pendingWake.queuedAt ?? now
      const latestQueuedAt = latestWake.queuedAt ?? now
      pendingWake.queuedAt = Math.min(existingQueuedAt, latestQueuedAt)
      const mergedNotifications = pendingWake.notifications.reduce(
        (notifications, notification) => mergeParentWakeNotifications(notifications, notification),
        [...latestWake.notifications],
      )
      pendingWake.silentNotices = silentNoticesOf(mergedNotifications, [pendingWake, latestWake])
      pendingWake.notifications = mergedNotifications
      pendingWake.shouldReply = pendingWake.shouldReply || latestWake.shouldReply
      pendingWake.promptContext = latestWake.promptContext
      pendingWake.arrivedAt = { ...latestWake.arrivedAt, ...pendingWake.arrivedAt }
      pendingWake.noReplyAdmittedAt ??= latestWake.noReplyAdmittedAt
      if (latestWake.admittedNotifications) {
        pendingWake.admittedNotifications = [
          ...new Set([...(pendingWake.admittedNotifications ?? []), ...latestWake.admittedNotifications]),
        ]
      }
      if (latestWake.retainedReplyReceipts) {
        pendingWake.retainedReplyReceipts = [...new Map([...(pendingWake.retainedReplyReceipts ?? []), ...latestWake.retainedReplyReceipts]
          .map((receipt) => [receipt.part.key, receipt])).values()]
      }
      pendingWake.toolCallDeferralStartedAt ??= latestWake.toolCallDeferralStartedAt
      pendingWake.allowEmptyAssistantTurnRetry ||= latestWake.allowEmptyAssistantTurnRetry
      pendingWake.lostDispatchRetry ||= latestWake.lostDispatchRetry
      pendingWake.sentAgainAt ??= latestWake.sentAgainAt
      if (latestWake.gateHoldExpiresAt !== undefined) {
        pendingWake.gateHoldExpiresAt = latestWake.gateHoldExpiresAt
      }
      if (latestWake.gateHistoryLimit !== undefined) pendingWake.gateHistoryLimit = latestWake.gateHistoryLimit
      if (latestWake.keyedNotices) pendingWake.keyedNotices = [...new Set([...(pendingWake.keyedNotices ?? []), ...latestWake.keyedNotices])]
      if (latestWake.displacedNotices) pendingWake.displacedNotices = [...new Set([...(pendingWake.displacedNotices ?? []), ...latestWake.displacedNotices])]
      const noAssistantOutputRetryCount = Math.max(
        pendingWake.noAssistantOutputRetryCount ?? 0,
        latestWake.noAssistantOutputRetryCount ?? 0,
      )
      if (noAssistantOutputRetryCount > 0) {
        pendingWake.noAssistantOutputRetryCount = noAssistantOutputRetryCount
      }
      return
    }
    const clonedWake = cloneParentWake(latestWake)
    clonedWake.queuedAt ??= now
    this.pendingParentWakes.set(sessionID, clonedWake)
  }

  scheduleFlush(sessionID: string, operation: () => Promise<void>, delayMs?: number): void {
    if (this.pendingParentWakeTimers.has(sessionID)) {
      return
    }

    const timer = setTimeout(() => {
      this.pendingParentWakeTimers.delete(sessionID)
      void this.options.enqueueNotificationForParent(sessionID, operation).catch((error) => {
        log("[background-agent] Failed to retry pending parent wake:", { sessionID, error })
      })
    }, delayMs ?? this.options.pendingRetryMs)
    unrefTimerHandle(timer)

    this.pendingParentWakeTimers.set(sessionID, timer)
  }

  clearTimer(sessionID: string): void {
    const timer = this.pendingParentWakeTimers.get(sessionID)
    if (!timer) {
      return
    }

    clearTimeout(timer)
    this.pendingParentWakeTimers.delete(sessionID)
    this.options.onWakeGone?.(sessionID)
  }

  shutdown(): void {
    for (const timer of this.pendingParentWakeTimers.values()) {
      clearTimeout(timer)
    }
    this.pendingParentWakeTimers.clear()
    this.pendingParentWakes.clear()
  }
}
