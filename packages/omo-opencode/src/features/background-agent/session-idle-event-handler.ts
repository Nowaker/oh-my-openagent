import { log } from "../../shared"
import { resolveSessionEventID } from "../../shared/event-session-id"
import { MIN_IDLE_TIME_MS } from "./constants"
import { taskOutputSince } from "./task-output-since"
import type { BackgroundTask } from "./types"

export function handleSessionIdleBackgroundEvent(args: {
  properties: Record<string, unknown>
  findBySession: (sessionID: string) => BackgroundTask | undefined
  idleDeferralTimers: Map<string, ReturnType<typeof setTimeout>>
  /** True for a child the poll decides on: paused, or whose last turn ended on an error. */
  completionHeldForPoll: (sessionID: string) => Promise<boolean>
  validateSessionHasOutput: (sessionID: string, outputSince?: number) => Promise<boolean>
  checkSessionTodos: (sessionID: string) => Promise<boolean>
  tryCompleteTask: (task: BackgroundTask, source: string) => Promise<boolean>
  emitIdleEvent: (sessionID: string) => void
}): void {
  const {
    properties,
    findBySession,
    idleDeferralTimers,
    completionHeldForPoll,
    validateSessionHasOutput,
    checkSessionTodos,
    tryCompleteTask,
    emitIdleEvent,
  } = args

  const sessionID = resolveSessionEventID(properties)
  if (!sessionID) return

  const task = findBySession(sessionID)
  if (!task || task.status !== "running") return
  const runId = task.runId
  const attemptID = task.currentAttemptID
  const isCurrent = () => task.status === "running" && task.sessionId === sessionID &&
    task.runId === runId && task.currentAttemptID === attemptID

  const startedAt = task.startedAt
  if (!startedAt) return

  const elapsedMs = Date.now() - startedAt.getTime()
  if (elapsedMs < MIN_IDLE_TIME_MS) {
    const remainingMs = MIN_IDLE_TIME_MS - elapsedMs
    if (!idleDeferralTimers.has(task.id)) {
      log("[background-agent] Deferring early session.idle:", {
        elapsedMs,
        remainingMs,
        taskId: task.id,
      })
      const timer = setTimeout(() => {
        idleDeferralTimers.delete(task.id)
        if (isCurrent()) emitIdleEvent(sessionID)
      }, remainingMs)
      idleDeferralTimers.set(task.id, timer)
    } else {
      log("[background-agent] session.idle already deferred:", { elapsedMs, taskId: task.id })
    }
    return
  }

  validateSessionHasOutput(sessionID, taskOutputSince(task))
    .then(async (hasValidOutput) => {
      if (!isCurrent()) {
        log("[background-agent] Task status changed during validation, skipping:", {
          taskId: task.id,
          status: task.status,
        })
        return
      }

      if (!hasValidOutput) {
        log("[background-agent] Session.idle but no valid output yet, waiting:", task.id)
        return
      }

      if (await completionHeldForPoll(sessionID)) {
        log("[background-agent] Session.idle on a paused or errored child, left to the poll:", task.id)
        return
      }

      const hasIncompleteTodos = await checkSessionTodos(sessionID)

      if (!isCurrent()) {
        log("[background-agent] Task status changed during todo check, skipping:", {
          taskId: task.id,
          status: task.status,
        })
        return
      }

      if (hasIncompleteTodos) {
        log("[background-agent] Task has incomplete todos, waiting for todo-continuation:", task.id)
        return
      }

      if (task.teamRunId) {
        log("[background-agent] Team member session went idle; skipping background auto-complete:", {
          taskId: task.id,
          teamRunId: task.teamRunId,
        })
        return
      }

      await tryCompleteTask(task, "session.idle event")
    })
    .catch((err) => {
      log("[background-agent] Error in session.idle handler:", err)
    })
}
