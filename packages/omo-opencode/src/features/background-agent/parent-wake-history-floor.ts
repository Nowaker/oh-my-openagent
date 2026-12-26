import { log } from "../../shared/logger"
import { TaskRunStore } from "../running-jobs/task-run-store"
import { recoveryPointerRunID, terminalRunIDs } from "./parent-wake-run-notice"

/** Slack between OMO's clock, which stamps a run's start, and the same host's clock stamping OpenCode's rows. */
const RUN_START_SKEW_MS = 60_000

/**
 * The oldest row time a wake or recovery pass must read: no notice, recovery pointer or reply for a run can be stored
 * in the parent before that run started, so history older than the earliest run start cannot decide them. Undefined
 * means "read the whole history": a notice was not sent yet and names no run, or a named run has no readable record.
 */
export function historyFloorFromRunStarts(startedAts: readonly number[]): number | undefined {
  if (startedAts.length === 0) return undefined
  return Math.min(...startedAts) - RUN_START_SKEW_MS
}

/**
 * `sentAt` is when this process, or the one whose receipts it took over, sent the notice; the earliest time when there
 * are several. A notice is sent only after a complete history showed no copy of it, so none is older, and the time
 * stands in for a run record that is gone. The same host's clock stamps the stored copy.
 */
export type HeldNotice = { readonly notice: string; readonly sentAt?: number }

export function runNoticesHistoryFloor(parentSessionId: string, notices: Iterable<HeldNotice>,
  store: Pick<TaskRunStore, "read"> = new TaskRunStore()): number | undefined {
  const startedAts: number[] = []
  try {
    for (const { notice, sentAt } of notices) {
      const pointer = recoveryPointerRunID(notice)
      const runIDs = pointer ? [pointer] : terminalRunIDs(notice)
      const records = runIDs.map((runID) => store.read(parentSessionId, runID))
      const known = records.flatMap((record) => record ? [record.startedAt] : [])
      if (known.length > 0 && known.length === records.length) startedAts.push(...known)
      else if (sentAt !== undefined) startedAts.push(sentAt)
      else return undefined
    }
  } catch (error) {
    if (!(error instanceof Error)) throw error
    log("[background-agent] Reading the whole parent history: a run record could not be read:", { parentSessionId, error: error.message })
    return undefined
  }
  return historyFloorFromRunStarts(startedAts)
}
