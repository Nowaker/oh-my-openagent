import type { PluginInput } from "@opencode-ai/plugin"
import type { BackgroundTask, LaunchInput } from "./types"

export const TASK_TTL_MS = 30 * 60 * 1000
export const TERMINAL_TASK_TTL_MS = 30 * 60 * 1000
export const MIN_STABILITY_TIME_MS = 10 * 1000
export const DEFAULT_STALE_TIMEOUT_MS = 2_700_000
export const DEFAULT_MESSAGE_STALENESS_TIMEOUT_MS = 3_600_000
export const DEFAULT_MAX_TOOL_CALLS = 4000
export const DEFAULT_CIRCUIT_BREAKER_CONSECUTIVE_THRESHOLD = 20
export const DEFAULT_CIRCUIT_BREAKER_ENABLED = true
export const MIN_RUNTIME_BEFORE_STALE_MS = 30_000
export const DEFAULT_SESSION_GONE_TIMEOUT_MS = 60_000
export const MIN_IDLE_TIME_MS = 5000
export const POLLING_INTERVAL_MS = 3000
export const TASK_CLEANUP_DELAY_MS = 10 * 60 * 1000
/** How long a run that was given up because nothing resumed it stays known, so that a late answer still reaches its parent. */
export const GIVEN_UP_RUN_KEPT_MS = 24 * 60 * 60 * 1000
/** How long after an owner starts it adopts the runs a dead owner left in the session it opened, so plugin start is not held up. */
export const RUN_ADOPTION_START_DELAY_MS = 5_000
/** How often a startup adoption pass that could not finish, or found an owner that still answers, is tried again, 5 s apart, before parent activity takes over. */
export const RUN_ADOPTION_RETRIES = 24
/**
 * A result an earlier process left whose child finished longer ago than this never wakes its parent: it is stored
 * without a turn, and the parent reads it in its next own one. On m4max 101 such results were waiting (2026-12-23).
 */
export const OLD_RESULT_AGE_MS = 24 * 60 * 60 * 1000
/** More old results than this for one parent are stored as one list instead of every full text. */
export const MAX_SEPARATE_OLD_RESULTS = 3

export type OpencodeClient = PluginInput["client"]

export interface MessagePartInfo {
  sessionID?: string
  type?: string
  tool?: string
}

export interface EventProperties {
  sessionID?: string
  info?: { id?: string }
  [key: string]: unknown
}

export interface BackgroundEvent {
  type: string
  properties?: EventProperties
}

export interface QueueItem {
  attemptID: string
  rawConcurrencyKey?: string
  task: BackgroundTask
  input: LaunchInput
}

export interface SubagentSessionCreatedEvent {
  sessionID: string
  parentID: string
  title: string
}

export type OnSubagentSessionCreated = (event: SubagentSessionCreatedEvent) => Promise<void>
