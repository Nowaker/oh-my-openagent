import { formatMonitorBatch } from "./envelope"
import type { MonitorRecord, OutputBatch } from "./types"

/** How much of a finished monitor's unread output is recorded for the next process. */
const MONITOR_MAX_BYTES = 64 * 1024
/**
 * The same for all finished monitors of one session. Their record is one file, which is written again at every change
 * and which Vibeterm reads only up to 256 KiB.
 */
const SESSION_MAX_BYTES = 128 * 1024

/** A monitor's part of its session's limit, with `finishedMonitors` of them owing output. */
export function undeliveredLimit(finishedMonitors: number): number {
  return Math.min(MONITOR_MAX_BYTES, Math.floor(SESSION_MAX_BYTES / finishedMonitors))
}

/**
 * The notices of a finished monitor's undelivered batches, oldest first, in at most `maxBytes` of JSON. The oldest go
 * first, and the first one kept says how many events are missing. The last, which reports the end, always stays.
 */
export function undeliveredNotices(record: MonitorRecord, batches: readonly OutputBatch[], maxBytes: number): string[] {
  const notices: string[] = []
  let bytes = 0
  let earlierEvents = batches.reduce((sum, batch) => sum + eventsOf(batch), 0)
  let withoutCount: string | undefined
  for (const batch of batches.toReversed()) {
    earlierEvents -= eventsOf(batch)
    const suppressedEvents = (batch.suppressedEvents ?? 0) + earlierEvents
    const asFirst = formatMonitorBatch(record, { ...batch, suppressedEvents }, record.counters)
    bytes += Buffer.byteLength(JSON.stringify(asFirst))
    if (withoutCount !== undefined && bytes > maxBytes) break
    if (withoutCount !== undefined) notices[0] = withoutCount
    withoutCount = formatMonitorBatch(record, batch, record.counters)
    notices.unshift(asFirst)
  }
  return notices
}

function eventsOf(batch: OutputBatch): number {
  return batch.lines.length + (batch.suppressedEvents ?? 0)
}
