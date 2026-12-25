import { log } from "../../shared"
import type { BackgroundTaskConfig } from "../../config/schema"
import type { BackgroundTask } from "./types"
import { readChildPause } from "./child-pause"
import type { ConcurrencyManager } from "./concurrency"
import type { OpencodeClient } from "./opencode-client"

import {
  DEFAULT_SESSION_GONE_TIMEOUT_MS,
  MIN_RUNTIME_BEFORE_STALE_MS,
  TERMINAL_TASK_TTL_MS,
  TASK_TTL_MS,
} from "./constants"
import { abortWithTimeout } from "./abort-with-timeout"
import { removeTaskToastTracking } from "./remove-task-toast-tracking"
import { checkSessionExistence, MIN_SESSION_GONE_POLLS } from "./session-existence"

import { isActiveSessionStatus } from "./session-status-classifier"

const TERMINAL_TASK_STATUSES = new Set<BackgroundTask["status"]>(["completed", "error", "cancelled", "interrupt"])

export function pruneStaleTasksAndNotifications(args: {
  tasks: Map<string, BackgroundTask>
  notifications: Map<string, BackgroundTask[]>
  onTaskPruned: (taskId: string, task: BackgroundTask, errorMessage: string) => void
  taskTtlMs?: number
  taskCleanupDelayMs?: number
  sessionStatuses?: SessionStatusMap
  hasPendingRemovalTimer?: (taskId: string) => boolean
  hasAttachedSyncSession?: (sessionID: string) => boolean
  isHandoffReserved?: (sessionID: string) => boolean
  /** Whether this process still runs the task's session; default true. */
  owns?: (sessionID: string) => boolean
}): void {
  const { tasks, notifications, onTaskPruned } = args
  const effectiveTtl = args.taskTtlMs ?? TASK_TTL_MS
  // Never prune earlier than the terminal TTL floor; shorter configured delays
  // are owned by scheduleTaskRemoval, which also handles sync attachments,
  // sibling deferral, archiving, and child session deletion.
  const terminalTtl = Math.max(TERMINAL_TASK_TTL_MS, args.taskCleanupDelayMs ?? 0)
  const now = Date.now()
  const tasksWithPendingNotifications = new Set<string>()

  for (const queued of notifications.values()) {
    for (const task of queued) {
      tasksWithPendingNotifications.add(task.id)
    }
  }

  for (const [taskId, task] of tasks.entries()) {
    if (task.sessionId && args.isHandoffReserved?.(task.sessionId)) continue
    if (TERMINAL_TASK_STATUSES.has(task.status)) {
      if (tasksWithPendingNotifications.has(taskId)) continue
      // scheduleTaskRemoval owns records it still tracks; pruning them here
      // would bypass its sync-continuation guard, sibling deferral, archive,
      // registry, and child session cleanup.
      if (args.hasPendingRemovalTimer?.(taskId)) continue
      if (task.sessionId && args.hasAttachedSyncSession?.(task.sessionId)) continue

      const completedAt = task.completedAt?.getTime()
      if (!completedAt) continue

      const age = now - completedAt
      if (age <= terminalTtl) continue

      removeTaskToastTracking(taskId)
      tasks.delete(taskId)
      continue
    }

    if (task.teamRunId || effectiveTtl === 0) {
      continue
    }

    if (task.status === "running") {
      // A running task is never given up for silence. One whose session another process has taken over is: that process
      // delivers its result, and nothing else would free the slot here.
      if (!task.sessionId || args.owns?.(task.sessionId) !== false || args.sessionStatuses === undefined) continue
      const status = args.sessionStatuses[task.sessionId]
      if ((status !== undefined && isActiveSessionStatus(status.type)) || readChildPause(status)) continue
    }

    const timestamp =
      task.status === "pending"
        ? task.queuedAt?.getTime()
        : (task.progress?.lastUpdate.getTime() ?? task.startedAt?.getTime())

    if (!timestamp) continue

    const age = now - timestamp
    if (age <= effectiveTtl) continue

    const ttlMinutes = Math.round(effectiveTtl / 60000)
    const errorMessage =
      task.status === "pending"
        ? `Task timed out while queued (${ttlMinutes} minutes)`
        : `Task timed out after ${ttlMinutes} minutes of inactivity`

    onTaskPruned(taskId, task, errorMessage)
  }

  for (const [sessionID, queued] of notifications.entries()) {
    if (queued.length === 0) {
      notifications.delete(sessionID)
      continue
    }

    if (effectiveTtl === 0) continue

    const validNotifications = queued.filter((task) => {
      if (!task.startedAt) return false
      const age = now - task.startedAt.getTime()
      return age <= effectiveTtl
    })

    if (validNotifications.length === 0) {
      notifications.delete(sessionID)
    } else if (validNotifications.length !== queued.length) {
      notifications.set(sessionID, validNotifications)
    }
  }
}

export type SessionStatusMap = Record<string, { type: string; paused?: unknown }>

async function interruptGoneTask(args: {
  task: BackgroundTask
  client: OpencodeClient
  directory?: string
  concurrencyManager: ConcurrencyManager
  notifyParentSession: (task: BackgroundTask) => Promise<void>
  onTaskInterrupted: (task: BackgroundTask) => void
  sessionID: string
  silentFor: string
  isCurrent: () => boolean
  abortSession?: (sessionId: string) => Promise<boolean>
}): Promise<void> {
  const { task, client, directory, concurrencyManager, notifyParentSession, onTaskInterrupted, sessionID, isCurrent } = args
  const reason = "session gone from status registry"

  if (!isCurrent()) return
  const aborted = await (args.abortSession ? args.abortSession(sessionID) : abortWithTimeout(client, sessionID))
  if (!isCurrent()) return
  if (!aborted) {
    const existence = await checkSessionExistence(client, sessionID, directory)
    if (existence !== "missing") {
      log("[background-agent] Task stale interruption skipped because session abort failed:", {
        taskId: task.id,
        sessionID,
        reason,
      })
      return
    }
    log("[background-agent] Session is gone and cannot be aborted; finalizing the stale task:", {
      taskId: task.id,
      sessionID,
      reason,
    })
  }

  if (!isCurrent()) return

  task.status = "cancelled"
  task.error = `Stale timeout (${reason} for ${args.silentFor}). This is a FINAL cancellation - do NOT create a replacement task. If the timeout is too short, increase 'background_task.sessionGoneTimeoutMs' in .omo/omo.jsonc.`
  task.completedAt = new Date()

  if (task.concurrencyKey) {
    concurrencyManager.release(task.concurrencyKey)
    task.concurrencyKey = undefined
  }

  onTaskInterrupted(task)
  log(`[background-agent] Task ${task.id} interrupted: ${reason}`)

  try {
    await notifyParentSession(task)
  } catch (err) {
    log("[background-agent] Error in notifyParentSession for stale task:", { taskId: task.id, error: err })
  }
}

/**
 * Ends the tasks whose session is gone and hands every other child to `watchSilence`. A child that is silent, idle or
 * whose status cannot be read is never stopped here.
 */
export async function checkAndInterruptStaleTasks(args: {
  tasks: Iterable<BackgroundTask>
  client: OpencodeClient
  directory?: string
  config: BackgroundTaskConfig | undefined
  concurrencyManager: ConcurrencyManager
  notifyParentSession: (task: BackgroundTask) => Promise<void>
  sessionStatuses?: SessionStatusMap
  onTaskInterrupted?: (task: BackgroundTask) => void
  watchSilence?: (task: BackgroundTask, sessionID: string, status: unknown) => Promise<void>
  abortSession?: (sessionId: string) => Promise<boolean>
  isHandoffReserved?: (sessionId: string) => boolean
}): Promise<void> {
  const {
    tasks,
    client,
    directory,
    config,
    concurrencyManager,
    notifyParentSession,
    sessionStatuses,
    onTaskInterrupted = (task) => removeTaskToastTracking(task.id),
  } = args
  if (sessionStatuses === undefined) return
  const sessionGoneTimeoutMs = config?.sessionGoneTimeoutMs ?? DEFAULT_SESSION_GONE_TIMEOUT_MS
  const now = Date.now()
  const interruptions: Array<Promise<void>> = []

  for (const task of tasks) {
    if (task.status !== "running") continue

    const { startedAt, sessionId: sessionID, runId, currentAttemptID: attemptId } = task
    if (!startedAt || !sessionID || args.isHandoffReserved?.(sessionID)) continue
    const isCurrent = () => !args.isHandoffReserved?.(sessionID) && task.status === "running" && task.sessionId === sessionID &&
      task.runId === runId && task.currentAttemptID === attemptId

    // A paused child (a person, another session, a Meridian park) is waiting; the parent was told why. The poll takes one
    // up that was unpaused since, and restarts its clock.
    const status = sessionStatuses[sessionID]
    if (readChildPause(status)) continue
    if (task.pausedAt !== undefined) continue
    if (status !== undefined) {
      task.consecutiveMissedPolls = 0
      if (task.teamRunId === undefined && (status.type === "idle" || isActiveSessionStatus(status.type)))
        await args.watchSilence?.(task, sessionID, status)
      continue
    }

    task.consecutiveMissedPolls = (task.consecutiveMissedPolls ?? 0) + 1
    if (task.consecutiveMissedPolls < MIN_SESSION_GONE_POLLS) continue

    const runtime = now - startedAt.getTime()
    const lastUpdate = task.progress?.lastUpdate
    if (lastUpdate && runtime < MIN_RUNTIME_BEFORE_STALE_MS) continue
    const silentMs = lastUpdate ? now - lastUpdate.getTime() : runtime
    if (silentMs <= sessionGoneTimeoutMs) continue

    const existence = await checkSessionExistence(client, sessionID, directory)
    if (!isCurrent()) continue
    if (existence === "exists") {
      task.consecutiveMissedPolls = 0
      // opencode lists no idle session, so one that is missing from the statuses and still exists is idle.
      if (task.teamRunId === undefined) await args.watchSilence?.(task, sessionID, { type: "idle" })
    }
    if (existence !== "missing") continue

    interruptions.push(
      interruptGoneTask({
        task,
        client,
        directory,
        concurrencyManager,
        notifyParentSession,
        onTaskInterrupted,
        sessionID,
        silentFor: `${Math.round(silentMs / 60000)}min${lastUpdate ? "" : " since start"}`,
        isCurrent,
        abortSession: args.abortSession,
      }),
    )
  }

  await Promise.all(interruptions)
}
