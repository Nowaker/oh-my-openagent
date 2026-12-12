import type { PluginInput } from "@opencode-ai/plugin"
import { OwnerWorkAdmissionError, type ReserveOwnerWork } from "../features/running-jobs/owner-idle"

type SessionNotificationConfig = {
  playSound: boolean
  soundPath: string
  idleConfirmationDelay: number
  skipIfIncompleteTodos: boolean
  maxTrackedSessions: number
  /** Grace period in ms to ignore late-arriving activity events after scheduling (default: 100) */
  activityGracePeriodMs?: number
  readonly reserveOwnerWork?: ReserveOwnerWork
}

type PendingNotification = {
  readonly timer: ReturnType<typeof setTimeout>
  readonly reservation: Disposable | undefined
}

export function createIdleNotificationScheduler(options: {
  ctx: PluginInput
  config: SessionNotificationConfig
  hasIncompleteTodos: (ctx: PluginInput, sessionID: string) => Promise<boolean>
  send: (ctx: PluginInput, sessionID: string) => Promise<void>
  playSound: (ctx: PluginInput, soundPath: string) => Promise<void>
}) {
  const notifiedSessions = new Set<string>()
  const pendingTimers = new Map<string, PendingNotification>()
  const sessionActivitySinceIdle = new Set<string>()
  const notificationVersions = new Map<string, number>()
  const executingNotifications = new Map<string, PendingNotification>()
  const scheduledAt = new Map<string, number>()
  let disposed = false

  const activityGracePeriodMs = options.config.activityGracePeriodMs ?? 100

  function cleanupOldSessions(): void {
    const maxSessions = options.config.maxTrackedSessions
    if (notifiedSessions.size > maxSessions) {
      const sessionsToRemove = Array.from(notifiedSessions).slice(0, notifiedSessions.size - maxSessions)
      sessionsToRemove.forEach((id) => {
        notifiedSessions.delete(id)
      })
    }
    if (sessionActivitySinceIdle.size > maxSessions) {
      const sessionsToRemove = Array.from(sessionActivitySinceIdle).slice(
        0,
        sessionActivitySinceIdle.size - maxSessions,
      )
      sessionsToRemove.forEach((id) => {
        sessionActivitySinceIdle.delete(id)
      })
    }
    if (notificationVersions.size > maxSessions) {
      const sessionsToRemove = Array.from(notificationVersions.keys()).slice(0, notificationVersions.size - maxSessions)
      sessionsToRemove.forEach((id) => {
        notificationVersions.delete(id)
      })
    }
    if (scheduledAt.size > maxSessions) {
      const sessionsToRemove = Array.from(scheduledAt.keys()).slice(0, scheduledAt.size - maxSessions)
      sessionsToRemove.forEach((id) => {
        scheduledAt.delete(id)
      })
    }
  }

  function cancelTimer(sessionID: string): void {
    const notification = pendingTimers.get(sessionID)
    if (!notification) return
    clearTimeout(notification.timer)
    pendingTimers.delete(sessionID)
    notification.reservation?.[Symbol.dispose]()
  }

  function cancelPendingNotification(sessionID: string): void {
    cancelTimer(sessionID)
    scheduledAt.delete(sessionID)
    sessionActivitySinceIdle.add(sessionID)
    notificationVersions.set(sessionID, (notificationVersions.get(sessionID) ?? 0) + 1)
  }

  function markSessionActivity(sessionID: string): void {
    const scheduledTime = scheduledAt.get(sessionID)
    if (
      activityGracePeriodMs > 0 &&
      scheduledTime !== undefined &&
      Date.now() - scheduledTime <= activityGracePeriodMs
    ) {
      return
    }

    cancelPendingNotification(sessionID)
    if (!executingNotifications.has(sessionID)) {
      notifiedSessions.delete(sessionID)
    }
  }

  async function executeNotification(sessionID: string, version: number, notification: PendingNotification): Promise<void> {
    if (pendingTimers.get(sessionID) !== notification) return
    pendingTimers.delete(sessionID)
    using reservation = notification.reservation

    if (executingNotifications.has(sessionID) || notificationVersions.get(sessionID) !== version) {
      scheduledAt.delete(sessionID)
      return
    }

    if (sessionActivitySinceIdle.has(sessionID)) {
      sessionActivitySinceIdle.delete(sessionID)
      scheduledAt.delete(sessionID)
      return
    }

    if (notifiedSessions.has(sessionID)) {
      scheduledAt.delete(sessionID)
      return
    }

    executingNotifications.set(sessionID, notification)
    try {
      if (options.config.skipIfIncompleteTodos) {
        const hasPendingWork = await options.hasIncompleteTodos(options.ctx, sessionID)
        if (hasPendingWork) return
      }

      if (executingNotifications.get(sessionID) !== notification || notificationVersions.get(sessionID) !== version) {
        return
      }

      if (sessionActivitySinceIdle.has(sessionID)) {
        sessionActivitySinceIdle.delete(sessionID)
        return
      }

      notifiedSessions.add(sessionID)

      await options.send(options.ctx, sessionID)

      if (options.config.playSound && options.config.soundPath) {
        await options.playSound(options.ctx, options.config.soundPath)
      }
    } finally {
      if (executingNotifications.get(sessionID) === notification) {
        executingNotifications.delete(sessionID)
        scheduledAt.delete(sessionID)
        if (sessionActivitySinceIdle.has(sessionID)) {
          notifiedSessions.delete(sessionID)
          sessionActivitySinceIdle.delete(sessionID)
        }
      }
    }
  }

  function scheduleIdleNotification(sessionID: string, prepare?: () => boolean): void {
    if (disposed) return
    if (notifiedSessions.has(sessionID)) return
    if (pendingTimers.has(sessionID)) return
    if (executingNotifications.has(sessionID)) return

    let reservation: Disposable | undefined
    try {
      reservation = options.config.reserveOwnerWork?.()
    } catch (error) {
      if (error instanceof OwnerWorkAdmissionError) return
      throw error
    }

    try {
      if (prepare?.() === false) return
      const scheduledTime = Date.now()
      const currentVersion = (notificationVersions.get(sessionID) ?? 0) + 1
      const notification: PendingNotification = {
        timer: setTimeout(() => {
          void executeNotification(sessionID, currentVersion, notification)
        }, options.config.idleConfirmationDelay),
        reservation,
      }
      pendingTimers.set(sessionID, notification)
      reservation = undefined
      sessionActivitySinceIdle.delete(sessionID)
      scheduledAt.set(sessionID, scheduledTime)
      notificationVersions.set(sessionID, currentVersion)
      cleanupOldSessions()
    } finally {
      reservation?.[Symbol.dispose]()
    }
  }

  function deleteSession(sessionID: string): void {
    cancelPendingNotification(sessionID)
    notifiedSessions.delete(sessionID)
    sessionActivitySinceIdle.delete(sessionID)
    notificationVersions.delete(sessionID)
    executingNotifications.delete(sessionID)
    scheduledAt.delete(sessionID)
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    for (const sessionID of pendingTimers.keys()) {
      cancelTimer(sessionID)
      scheduledAt.delete(sessionID)
    }
  }

  return {
    markSessionActivity,
    scheduleIdleNotification,
    deleteSession,
    dispose,
  }
}
