import { formatBackgroundNotice } from "@oh-my-opencode/utils/background-notice"
import { MONITOR_EXPIRED_SIGNAL } from "./process"
import type { MonitorCounters, OutputBatch } from "./types"

type MonitorEnvelopeRecord = {
  id: string
  label: string
  command: string
  status: string
  exitCode?: number
  signal?: string
  stoppedByPerson?: true
  timeoutMs?: number
  outputFile?: string
  eventsDelivered?: number
}

function formatDuration(ms: number): string {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`
  if (ms % 60_000 === 0) return `${ms / 60_000}m`
  return `${Math.round(ms / 1000)}s`
}

function endOf(record: MonitorEnvelopeRecord): { status: string; next?: string } {
  const events = record.eventsDelivered ?? 0
  if (record.stoppedByPerson) return { status: "stopped by the user", next: "do not start it again unless the user asks for it" }
  if (record.signal === MONITOR_EXPIRED_SIGNAL) {
    const after = record.timeoutMs === undefined ? "" : ` after ${formatDuration(record.timeoutMs)}`
    return {
      status: `expired${after}, ${events} event${events === 1 ? "" : "s"} delivered`,
      next: `start it again if you still need the watch${events === 0 ? ", with a wider filter if the silence was unexpected" : ""}`,
    }
  }
  if (record.status === "failed") return { status: "failed, it could not keep running" }
  const how =
    record.signal !== undefined
      ? `, signal ${record.signal}`
      : record.exitCode !== undefined
        ? `, exit code ${record.exitCode}`
        : ""
  return { status: `ended${how}` }
}

/**
 * One notice per delivered batch: each stdout line of the batch is an event. Delivery dedupe finds it by the monitor's
 * ID and the batch number. The output file is named when the monitor ends or lines are missing here; the call that
 * started it named it too.
 */
export function formatMonitorBatch(
  record: MonitorEnvelopeRecord,
  batch: OutputBatch,
  counters: MonitorCounters,
): string {
  const end = batch.stillRunning ? undefined : endOf(record)
  const suppressed = batch.suppressedEvents ?? 0
  const incomplete = suppressed > 0 || counters.droppedMatched > 0
  return formatBackgroundNotice({
    call: "vibeterm_monitor_event", status: end?.status ?? "running", from: "program",
    fields: [
      ["id", record.id],
      ["batch", String(batch.batchSeq)],
      ["monitor", record.label],
      ["suppressed", suppressed > 0 ? `${suppressed} events, more than could be delivered` : undefined],
      ["dropped", counters.droppedMatched > 0 ? `${counters.droppedMatched} lines are only in full_output` : undefined],
      ["next", end ? end.next : suppressed > 0 ? `consider background_cancel(taskId="${record.id}") and a more selective filter` : undefined],
      ["full_output", end || incomplete ? record.outputFile : undefined, Infinity],
    ],
    body: batch.lines.map(({ text }) => text).join("\n"),
  })
}
