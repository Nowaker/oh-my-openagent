import type { TaskResult } from "./task-result-tracker"
import type { BackgroundTask, BackgroundTaskResultWake } from "./types"

/** opencode's `BackgroundItem`: one line of the list it shows above its prompt. */
export type BackgroundItem = {
  id: string
  /** The tool that started it. */
  tool: string
  title: string
  /** The session of a subagent that has begun. */
  childSessionID?: string
  startedAt: number
  endedAt?: number
  status: "running" | "paused" | "completed" | "failed" | "cancelled"
  note?: string
  wake?: BackgroundTaskResultWake
  /** Its result was handed over with this `wake`, which no longer changes. */
  wakeFixed?: boolean
  resultMessageID?: string
  failureStartsTurn?: boolean
}

export function resultStartsTurn(task: Pick<BackgroundTask, "wake" | "resultWake">): boolean {
  return task.resultWake === undefined ? task.wake !== "none" : task.resultWake === "turn"
}

const itemOf = (task: BackgroundTask) => ({
  id: task.id,
  tool: "task",
  title: `${task.agent}: ${task.description}`,
  ...(task.sessionId ? { childSessionID: task.sessionId } : {}),
  startedAt: (task.startedAt ?? task.queuedAt ?? new Date()).getTime(),
})

export function runningItem(task: BackgroundTask): BackgroundItem {
  const startsTurn = resultStartsTurn(task)
  return {
    ...itemOf(task),
    status: task.pausedAt === undefined ? "running" : "paused",
    ...(task.pausedAt !== undefined && task.pauseReason ? { note: task.pauseReason } : {}),
    wake: startsTurn ? "turn" : "queue",
    ...(!startsTurn && task.resultWake === undefined ? { failureStartsTurn: true } : {}),
  }
}

export function endedItem({ task, wake, notice, messageID }: TaskResult): BackgroundItem {
  return {
    ...itemOf(task),
    endedAt: (task.completedAt ?? new Date()).getTime(),
    status: task.status === "completed" || task.status === "cancelled" ? task.status : "failed",
    wake: wake ?? (resultStartsTurn(task) ? "turn" : "queue"),
    ...(notice ? { wakeFixed: true } : {}),
    ...(messageID !== undefined ? { resultMessageID: messageID } : {}),
  }
}
