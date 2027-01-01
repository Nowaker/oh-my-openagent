import { stripInternalInitiatorMarkers } from "../../shared/internal-initiator-marker"
import { identifyRunWakePart } from "./parent-wake-run-notice"
import type { BackgroundTask, BackgroundTaskResultWake } from "./types"

/** Ended tasks followed for parents nobody looks at, oldest dropped first. */
const RESULT_LIMIT = 200

export type TaskResult = {
  readonly task: BackgroundTask & { readonly runId: string }
  /** What the notice does to the parent, fixed once there is a `notice`; the person's choice before. */
  wake?: BackgroundTaskResultWake
  /** The notice that carries the result; a fan-out group's members share one. */
  notice?: { readonly text: string; readonly key: string }
  /** The parent's message that holds the notice. */
  messageID?: string
}

/** Follows the result of each ended task run to the parent's message that holds it. Whether that was read, opencode tells. */
export class TaskResultTracker {
  private readonly results = new Map<string, TaskResult>()

  add(task: TaskResult["task"]): void {
    if (this.results.has(task.runId)) return
    this.results.set(task.runId, { task, ...(task.resultWake ? { wake: task.resultWake } : {}) })
    for (const runId of [...this.results.keys()].slice(0, Math.max(0, this.results.size - RESULT_LIMIT))) this.results.delete(runId)
  }

  get(runId: string): TaskResult | undefined {
    return this.results.get(runId)
  }

  list(parentSessionId: string): TaskResult[] {
    return [...this.results.values()].filter((result) => result.task.parentSessionId === parentSessionId)
  }

  drop(runId: string): void {
    this.results.delete(runId)
  }

  /** The results that share this task's notice, its own included: a fan-out group reports as one. */
  sharing(result: TaskResult): TaskResult[] {
    const { groupId, parentSessionId } = result.task
    return groupId === undefined ? [result] : this.list(parentSessionId).filter(({ task }) => task.groupId === groupId)
  }

  /** The notice goes to the parent's queue, and every try to send it from there keeps this `wake`. */
  queued(result: TaskResult, text: string, wake: BackgroundTaskResultWake): void {
    const notice = { text, key: identifyRunWakePart(result.task.parentSessionId, text).key }
    for (const member of this.sharing(result)) Object.assign(member, { notice, wake })
  }

  /** A part of a message in a parent. True when it is the stored notice of a result followed here. */
  observePart(parentSessionId: string, part: unknown): boolean {
    if (typeof part !== "object" || part === null || !("messageID" in part) || typeof part.messageID !== "string") return false
    if (!("text" in part) || typeof part.text !== "string" || !("metadata" in part)) return false
    const key = typeof part.metadata === "object" && part.metadata !== null && "omoParentWake" in part.metadata ? part.metadata.omoParentWake : undefined
    if (key === undefined) return false
    const { messageID, text } = part
    const stored = this.list(parentSessionId).filter(({ notice, messageID }) =>
      notice?.key === key && messageID === undefined && stripInternalInitiatorMarkers(text) === notice?.text)
    for (const result of stored) result.messageID = messageID
    return stored.length > 0
  }
}
