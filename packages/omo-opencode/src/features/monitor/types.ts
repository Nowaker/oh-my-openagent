import type { BackgroundItem } from "../background-agent/background-items"

export type MonitorId = string

export type MonitorMode = "idle" | "live_safe"
export type MonitorStatus = "starting" | "running" | "exited" | "stopped" | "failed"
/** Whether a monitor's events start turns, or are stored to be read with the next message. */
export type MonitorWake = "turn" | "queue"
export type OutputStreamType = "stdout" | "stderr"

export interface MonitorCounters {
  totalLines: number
  matchedLines: number
  unmatchedLines: number
  droppedMatched: number
  droppedUnmatched: number
  bytesDropped: number
  lastSequence: number
}

export interface OutputLine {
  stream: OutputStreamType
  seq: number
  text: string
  truncated?: boolean
}

export interface OutputBatch {
  monitorId: MonitorId
  batchSeq: number
  lines: OutputLine[]
  stillRunning: boolean
  /** Events left out around this batch: over the rate limit, or more than the queue of a waiting session holds. */
  suppressedEvents?: number
}

/** Batches a session has not been given yet, oldest first. */
export interface UndeliveredBatches {
  /** When the oldest was queued, in epoch ms. */
  queuedAt: number
  batches: readonly OutputBatch[]
}

/** The output of a finished monitor that its session has not been given yet. */
export interface UndeliveredMonitorOutput {
  id: MonitorId
  parentSessionId: string
  label: string
  outputFile?: string
  /** When the oldest of it was queued, in epoch ms. */
  queuedAt: number
  /** The notices it still owes, oldest first, within a size limit. */
  notices: string[]
}

export interface MonitorRecord {
  id: MonitorId
  command: string
  label: string
  mode: MonitorMode
  parentSessionId: string
  startedAt: Date
  status: MonitorStatus
  exitCode?: number
  signal?: string
  counters: MonitorCounters
  /** How long it may run before it is stopped; undefined runs until its source ends. */
  timeoutMs?: number
  /** Every stdout and stderr line, for `read`. */
  outputFile?: string
  /** Events (stdout lines) delivered to the parent so far. */
  eventsDelivered: number
  endedAt?: Date
  /** A person ended it, not its source. */
  stoppedByPerson?: true
  /** The person's choice for the events not offered yet; they start turns unless it says otherwise. */
  wake?: MonitorWake
  /** What the report of the end does, fixed since it was first offered, or that nobody took it. */
  endOffered?: MonitorWake | "dropped"
  /** The parent's message that holds the report of the end. */
  endMessageID?: string
}

export interface MonitorManager {
  start(opts: MonitorStartOpts): Promise<MonitorRecord>
  stop(id: MonitorId): Promise<void>
  list(sessionId: string): MonitorRecord[]
  /** Every monitor still starting or running, across sessions. */
  listRunning(): MonitorRecord[]
  /** Every finished monitor whose session has not been given all of its output, across sessions. */
  listUndelivered(): UndeliveredMonitorOutput[]
  get(id: MonitorId): MonitorRecord | undefined
  getOutput(id: MonitorId, opts: MonitorOutputQuery): MonitorOutputResult
  stopSessionMonitors(sessionId: string): Promise<void>
  handleEvent(event: MonitorManagerEvent): void
  /** A part of a message in a parent session, which may be the report of a monitor's end. */
  observePart(sessionId: string, part: unknown): void
  listBackgroundItems(sessionId: string): BackgroundItem[]
  setWake(sessionId: string, id: MonitorId, wake: MonitorWake, stop?: boolean): { wake: MonitorWake; late: boolean } | undefined
  stopBackgroundItem(sessionId: string, id: MonitorId): Promise<boolean | undefined>
  shutdown(): Promise<void>
}

export interface MonitorStartOpts {
  command: string
  label?: string
  mode?: MonitorMode
  matchPattern?: string
  parentSessionId: string
  parentMessageId?: string
  /** Per-call runtime limit; capped by monitor.max_runtime_ms. Undefined or 0: until the source ends (still capped). */
  timeoutMs?: number
}

export interface MonitorOutputQuery {
  stream?: "matched" | "unmatched" | "all"
  since_sequence?: number
  limit?: number
}

export interface MonitorOutputResult {
  lines: OutputLine[]
  counters: MonitorCounters
}

export type MonitorManagerEvent =
  { type: "session.idle"; sessionId: string } | { type: "session.deleted"; sessionId: string }

export interface MonitorStartArgs {
  command: string
  label?: string
  mode?: MonitorMode
  match_pattern?: string
}

export interface MonitorOutputArgs {
  monitor_id: string
  stream?: "matched" | "unmatched" | "all"
  since_sequence?: number
  limit?: number
}
