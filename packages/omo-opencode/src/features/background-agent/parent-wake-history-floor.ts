import { log } from "../../shared/logger"
import { TaskRunStore } from "../running-jobs/task-run-store"
import { recoveryPointerRunID, terminalRunIDs } from "./parent-wake-run-notice"

/** Slack between OMO's clock, which stamps a run's start, and the same host's clock stamping OpenCode's rows. */
const RUN_START_SKEW_MS = 60_000

/**
 * The oldest row time a wake or recovery pass must read: no notice, recovery pointer or reply for a run can be stored
 * in the parent before that run started, so history older than the earliest run start cannot decide them. Undefined
 * means "read the whole history": a notice names no run, or a named run has no readable record. `dispatchedSince` stands
 * in for a missing record: when this process queued a notice that it also dispatched itself.
 */
export function historyFloorFromRunStarts(startedAts: readonly number[]): number | undefined {
  if (startedAts.length === 0) return undefined
  return Math.min(...startedAts) - RUN_START_SKEW_MS
}

export function runNoticesHistoryFloor(parentSessionId: string, notices: Iterable<string>,
  store: Pick<TaskRunStore, "read"> = new TaskRunStore(),
  dispatchedSince: (notice: string) => number | undefined = () => undefined): number | undefined {
  const startedAts: number[] = []
  try {
    for (const notice of notices) {
      const pointer = recoveryPointerRunID(notice)
      const runIDs = pointer ? [pointer] : terminalRunIDs(notice)
      const starts = runIDs.map((runID) => store.read(parentSessionId, runID)?.startedAt ?? dispatchedSince(notice))
      if (starts.length === 0 || !starts.every((start) => start !== undefined)) return undefined
      startedAts.push(...starts)
    }
  } catch (error) {
    if (!(error instanceof Error)) throw error
    log("[background-agent] Reading the whole parent history: a run record could not be read:", { parentSessionId, error: error.message })
    return undefined
  }
  return historyFloorFromRunStarts(startedAts)
}
