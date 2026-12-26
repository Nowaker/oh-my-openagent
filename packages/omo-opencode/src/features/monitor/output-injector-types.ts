import type {
  InternalPromptDispatchArgs,
  InternalPromptDispatchResult,
  PromptAsyncInput,
  PromptDispatchClient,
} from "@oh-my-opencode/utils/prompt-async-gate/types"
import type { ReserveOwnerWork } from "../running-jobs/owner-idle"
import type { HostNoticeSink } from "./host-notice"
import type { MonitorRecord, OutputBatch } from "./types"

export type MonitorPromptClient = PromptDispatchClient & InternalPromptDispatchArgs<PromptAsyncInput>["client"]

export type MonitorOutputInjectorDeps = {
  readonly client: MonitorPromptClient
  readonly directory: string
  readonly pendingRetryMs: number
  readonly acceptedMessageSkewMs: number
  readonly userMessageInProgressWindowMs: number
  readonly postDispatchHoldMs: number
  readonly reserveOwnerWork?: ReserveOwnerWork
  /** The session has this batch, or never can. */
  readonly onDelivered?: (record: MonitorRecord, batch: OutputBatch) => void
  /** Undefined keeps the unbounded legacy deferral. */
  readonly maxActiveDeferMs?: number
  readonly dispatchInternalPrompt?: (
    args: InternalPromptDispatchArgs<PromptAsyncInput>,
  ) => Promise<InternalPromptDispatchResult>
  /** The host's notice sink for an idle session's batch (default: the one published on `globalThis`). */
  readonly hostNoticeSink?: () => HostNoticeSink | null
  /** How long one handover to the host may take before it is offered again (default `HOST_NOTICE_TIMEOUT_MS`). */
  readonly hostNoticeTimeoutMs?: number
  /** The report of a monitor's end was offered, so its `wake` no longer changes. */
  readonly onEndOffered?: (sessionID: string) => void
  readonly now?: () => number
  readonly settleAfterSessionIdle?: () => Promise<void>
  readonly scheduleFlush?: (monitorId: string, delayMs: number, operation: () => Promise<void>) => void
  /** The parent's agent, model and tools for a notice prompt (default: read from the parent's messages). */
  readonly resolvePromptContext?: (
    client: MonitorPromptClient,
    directory: string,
    sessionID: string,
  ) => Promise<{
    agent?: string
    model?: { providerID: string; modelID: string }
    variant?: string
    tools?: Record<string, boolean>
  }>
}

export type MonitorSessionMessage = {
  info?: {
    role?: string
    finish?: string
    time?: { created?: unknown }
  }
  role?: string
  finish?: string
  time?: { created?: unknown }
  parts?: Array<{
    type?: string
    text?: string
    synthetic?: boolean
    metadata?: unknown
    content?: unknown
    state?: { status?: unknown }
  }>
}

export type PendingMonitorOutput = {
  record: MonitorRecord
  batches: OutputBatch[]
}

export type DispatchedMonitorOutput = {
  record: MonitorRecord
  batch: OutputBatch
  content: string
  dispatchedAt: number
}
