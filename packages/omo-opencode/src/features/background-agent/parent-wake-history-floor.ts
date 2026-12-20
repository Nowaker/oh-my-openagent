import { log } from "../../shared/logger"
import { TaskRunStore } from "../running-jobs/task-run-store"
import { noticeAt, recoveryPointerRunID, terminalRunIDs } from "./parent-wake-run-notice"

/** Slack between OMO's clock, which stamps a run's start, and the same host's clock stamping OpenCode's rows. */
const RUN_START_SKEW_MS = 60_000

/**
 * The oldest row time a wake or recovery pass must read: no notice, recovery pointer or reply for a run can be stored
 * in the parent before that run started, so history older than the earliest run start cannot decide them. A notice
 * that names no run is bounded the same way by the time written into it (`noticeAt`). Undefined means "read the whole
 * history": a notice names no run and carries no time, or a named run has no readable record.
 */
export function historyFloorFromRunStarts(startedAts: readonly number[]): number | undefined {
  if (startedAts.length === 0) return undefined
  return Math.min(...startedAts) - RUN_START_SKEW_MS
}

export function runNoticesHistoryFloor(parentSessionId: string, notices: Iterable<string>,
  store: Pick<TaskRunStore, "read"> = new TaskRunStore()): number | undefined {
  const startedAts: number[] = []
  try {
    for (const notice of notices) {
      const pointer = recoveryPointerRunID(notice)
      const runIDs = pointer ? [pointer] : terminalRunIDs(notice)
      if (runIDs.length === 0) {
        const at = noticeAt(notice)
        if (at === undefined) return undefined
        startedAts.push(at)
        continue
      }
      for (const runID of runIDs) {
        const record = store.read(parentSessionId, runID)
        if (!record) return undefined
        startedAts.push(record.startedAt)
      }
    }
  } catch (error) {
    if (!(error instanceof Error)) throw error
    log("[background-agent] Reading the whole parent history: a run record could not be read:", { parentSessionId, error: error.message })
    return undefined
  }
  return historyFloorFromRunStarts(startedAts)
}
