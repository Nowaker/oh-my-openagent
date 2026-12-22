import { createInternalAgentTextPart, isAmbiguousPostDispatchPromptFailure, log } from "../../shared"
import { isSessionActive as isOpenCodeSessionActive, settleAfterSessionIdle } from "../../shared/session-idle-settle"
import { dispatchInternalPrompt, isInternalPromptDispatchAccepted } from "../../shared/prompt-async-gate"
import type {
  InternalPromptDispatchArgs,
  InternalPromptDispatchResult,
  PromptAsyncInput,
} from "@oh-my-opencode/utils/prompt-async-gate/types"
import { formatMonitorBatch } from "./envelope"
import { hostNoticeSink, type HostNoticeSink } from "./host-notice"
import { resolveMonitorParentPromptContext } from "./parent-prompt-context"
import {
  hasAcceptedMessageAfterDispatchedMonitorOutput,
  isUserMessageInProgress,
  latestAssistantTurnBlocksMonitorOutput,
} from "./output-injector-session-inspect"
import type { DispatchedMonitorOutput, MonitorOutputInjectorDeps, PendingMonitorOutput } from "./output-injector-types"
import type { MonitorRecord, OutputBatch } from "./types"

const SAME_SOURCE_RETRY_MS = 2_000

type MonitorDispatch = { handoffStarted: boolean }

export class MonitorOutputInjector {
  private readonly pendingOutputs: Map<string, PendingMonitorOutput> = new Map()
  private readonly dispatchedOutputs: Map<string, DispatchedMonitorOutput> = new Map()
  private readonly deliveredSources: Set<string> = new Set()
  private readonly queuedAtBySource: Map<string, number> = new Map()
  private readonly cancelledMonitors = new Set<string>()
  private readonly inFlightOutputs = new Map<string, Set<MonitorDispatch>>()
  private readonly drainReceipts = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()

  constructor(private readonly deps: MonitorOutputInjectorDeps) {
    if (deps.postDispatchHoldMs <= 0) {
      throw new Error("MonitorOutputInjector requires a nonzero postDispatchHoldMs")
    }
  }

  queueBatch(record: MonitorRecord, batch: OutputBatch): void {
    if (this.cancelledMonitors.has(record.id)) return
    const source = this.createSource(record, batch)
    if (this.deliveredSources.has(source)) {
      return
    }

    this.rememberQueuedAt(source)

    const pending = this.pendingOutputs.get(record.id)
    if (pending) {
      pending.record = record
      if (!pending.batches.some((existingBatch) => this.createSource(record, existingBatch) === source)) {
        pending.batches.push(batch)
      }
    } else {
      this.pendingOutputs.set(record.id, { record, batches: [batch] })
    }

    this.scheduleFlush(record.id, 0)
  }

  getPendingBatches(monitorId: string): OutputBatch[] {
    return [...(this.pendingOutputs.get(monitorId)?.batches ?? [])]
  }

  cancelMonitor(monitorId: string): void {
    this.cancelledMonitors.add(monitorId)
    this.pendingOutputs.delete(monitorId)
    const inFlight = this.inFlightOutputs.get(monitorId)
    if (inFlight) {
      for (const output of inFlight) {
        if (!output.handoffStarted) inFlight.delete(output)
      }
    }
    this.resolveIfDrained(monitorId)
  }

  whenDrained(monitorId: string): Promise<void> {
    if (this.isDrained(monitorId)) return Promise.resolve()
    const receipt = this.drainReceipts.get(monitorId) ?? Promise.withResolvers<void>()
    this.drainReceipts.set(monitorId, receipt)
    return receipt.promise
  }

  private isDrained(monitorId: string): boolean {
    return !this.pendingOutputs.get(monitorId)?.batches.length && !this.inFlightOutputs.get(monitorId)?.size
  }

  private resolveIfDrained(monitorId: string): void {
    if (!this.isDrained(monitorId)) return
    const receipt = this.drainReceipts.get(monitorId)
    this.drainReceipts.delete(monitorId)
    receipt?.resolve()
  }

  async flushMonitor(monitorId: string): Promise<void> {
    const pending = this.pendingOutputs.get(monitorId)
    if (!pending || pending.batches.length === 0) {
      this.pendingOutputs.delete(monitorId)
      return
    }

    const sessionID = pending.record.parentSessionId
    const hasForcedTerminalBatch = this.hasTerminalBatchOverActiveDeferCeiling(pending)
    let sessionActive = await this.isSessionActive(sessionID)
    if (!sessionActive) {
      await this.settleAfterSessionIdle()
      sessionActive = await this.isSessionActive(sessionID)
      if (sessionActive && !hasForcedTerminalBatch) {
        this.scheduleFlush(monitorId)
        return
      }
    } else if (!hasForcedTerminalBatch) {
      this.scheduleFlush(monitorId)
      return
    }

    if (sessionActive && hasForcedTerminalBatch) {
      const forcedTerminalBatches: OutputBatch[] = []
      const remainingBatches: OutputBatch[] = []
      for (const batch of pending.batches) {
        const destination = this.shouldForceActiveDispatch(pending.record, batch)
          ? forcedTerminalBatches
          : remainingBatches
        destination.push(batch)
      }
      pending.batches = [...forcedTerminalBatches, ...remainingBatches]
    }

    // A batch past the busy-parent delay goes into the running turn, which reads it at its next tool step, so the turn
    // being mid-tool does not hold it back.
    if (
      !hasForcedTerminalBatch &&
      (await latestAssistantTurnBlocksMonitorOutput(this.deps.client, this.deps.directory, sessionID))
    ) {
      this.scheduleFlush(monitorId)
      log("[monitor] Deferred output injection because latest assistant turn blocks internal prompts:", {
        sessionID,
        monitorId,
      })
      return
    }

    if (
      await isUserMessageInProgress(
        this.deps.client,
        this.deps.directory,
        sessionID,
        this.now(),
        this.deps.userMessageInProgressWindowMs,
      )
    ) {
      this.scheduleFlush(monitorId)
      log("[monitor] Deferred output injection because user message just arrived:", { sessionID, monitorId })
      return
    }

    while (!this.cancelledMonitors.has(monitorId) && pending.batches.length > 0) {
      const batch = pending.batches[0]
      if (!batch) {
        break
      }

      const source = this.createSource(pending.record, batch)
      if (this.deliveredSources.has(source)) {
        pending.batches.shift()
        continue
      }

      const forceActiveDispatch = this.shouldForceActiveDispatch(pending.record, batch)
      if (sessionActive && !forceActiveDispatch) {
        this.scheduleFlush(monitorId)
        return
      }

      pending.batches.shift()
      this.deleteIfDrained(monitorId, pending)

      const inFlight = this.inFlightOutputs.get(monitorId) ?? new Set<MonitorDispatch>()
      const output = { handoffStarted: false }
      inFlight.add(output)
      this.inFlightOutputs.set(monitorId, inFlight)
      try {
        const delivered = await this.dispatchBatch(pending.record, batch, {
          source,
          forceActiveDispatch,
          sessionIdle: !sessionActive,
          output,
        })
        if (!delivered) {
          this.requeueBatch(pending.record, batch)
          return
        }
      } finally {
        inFlight.delete(output)
        if (inFlight.size === 0 && this.inFlightOutputs.get(monitorId) === inFlight) this.inFlightOutputs.delete(monitorId)
        this.resolveIfDrained(monitorId)
      }
    }

    this.deleteIfDrained(monitorId, pending)
    this.resolveIfDrained(monitorId)
  }

  // A batch queued while a dispatch is awaited lands in a new pending entry, which this flush must not delete.
  private deleteIfDrained(monitorId: string, pending: PendingMonitorOutput): void {
    if (pending.batches.length === 0 && this.pendingOutputs.get(monitorId) === pending) {
      this.pendingOutputs.delete(monitorId)
    }
  }

  private async dispatchBatch(
    record: MonitorRecord,
    batch: OutputBatch,
    dispatch: {
      readonly source: string
      readonly forceActiveDispatch: boolean
      readonly sessionIdle: boolean
      readonly output: MonitorDispatch
    },
  ): Promise<boolean> {
    const { source, forceActiveDispatch, sessionIdle, output } = dispatch
    const sessionID = record.parentSessionId
    const content = formatMonitorBatch(record, batch, record.counters)
    // A batch that would start a turn goes through the host's queue, which may hold it; a running turn takes it now.
    const sink = sessionIdle ? (this.deps.hostNoticeSink ?? hostNoticeSink)() : null
    if (sink) {
      const handed = await this.handToHost(sink, record, batch, { source, content, output })
      if (handed !== "direct") return handed
    }
    const promptContext = await (this.deps.resolvePromptContext ?? resolveMonitorParentPromptContext)(
      this.deps.client,
      this.deps.directory,
      sessionID,
    )
    if (this.cancelledMonitors.has(record.id)) return false
    const dispatchStartedAt = this.now()

    try {
      output.handoffStarted = true
      const promptResult = await this.dispatchInternalPrompt({
        mode: "async",
        client: this.deps.client,
        sessionID,
        source,
        settleMs: 0,
        queueBehavior: "defer",
        postDispatchHoldMs: this.deps.postDispatchHoldMs,
        checkStatus: !forceActiveDispatch,
        checkToolState: !forceActiveDispatch,
        shouldDispatch: () => !this.cancelledMonitors.has(record.id),
        ...(this.deps.reserveOwnerWork ? { reserveDispatch: this.deps.reserveOwnerWork } : {}),
        input: {
          path: { id: sessionID },
          body: {
            noReply: false,
            ...promptContext,
            parts: [createInternalAgentTextPart(content)],
          },
          query: { directory: this.deps.directory },
        },
      })

      if (promptResult.status === "failed") {
        if (
          isAmbiguousPostDispatchPromptFailure(promptResult) &&
          (await hasAcceptedMessageAfterDispatchedMonitorOutput(
            this.deps.client,
            this.deps.directory,
            sessionID,
            {
              record,
              batch,
              content,
              dispatchedAt: dispatchStartedAt,
            },
            this.deps.acceptedMessageSkewMs,
          ))
        ) {
          this.trackDelivered(source, { record, batch, content, dispatchedAt: dispatchStartedAt })
          log("[monitor] Treated failed monitor output prompt as accepted after observing session history:", {
            sessionID,
            monitorId: record.id,
            batchSeq: batch.batchSeq,
            error: promptResult.error,
          })
          return true
        }
        throw promptResult.error
      }

      if (promptResult.status === "reserved" && promptResult.reservedBy === source) {
        if (this.dispatchedOutputs.has(source)) {
          log("[monitor] Suppressed duplicate monitor output during promptAsync gate hold:", {
            sessionID,
            monitorId: record.id,
            batchSeq: batch.batchSeq,
          })
          return true
        }
        this.scheduleFlush(record.id, SAME_SOURCE_RETRY_MS)
        return false
      }

      if (!isInternalPromptDispatchAccepted(promptResult)) {
        this.scheduleFlush(record.id)
        log("[monitor] Deferred output injection skipped by promptAsync gate:", {
          sessionID,
          monitorId: record.id,
          batchSeq: batch.batchSeq,
          status: promptResult.status,
        })
        return false
      }

      this.trackDelivered(source, { record, batch, content, dispatchedAt: dispatchStartedAt })
      log("[monitor] Sent deferred monitor output:", {
        sessionID,
        monitorId: record.id,
        batchSeq: batch.batchSeq,
        forceActiveDispatch,
      })
      return true
    } catch (error) {
      this.scheduleFlush(record.id)
      log("[monitor] Failed to send deferred monitor output:", {
        sessionID,
        monitorId: record.id,
        batchSeq: batch.batchSeq,
        error,
      })
      return false
    }
  }

  private async handToHost(
    sink: HostNoticeSink,
    record: MonitorRecord,
    batch: OutputBatch,
    handoff: { readonly source: string; readonly content: string; readonly output: MonitorDispatch },
  ): Promise<boolean | "direct"> {
    const { source, content, output } = handoff
    const sessionID = record.parentSessionId
    if (this.cancelledMonitors.has(record.id)) return false
    const fields = { sessionID, monitorId: record.id, batchSeq: batch.batchSeq }
    const dispatchedAt = this.now()
    output.handoffStarted = true
    try {
      const result = await sink.deliver({ sessionID, key: source, text: createInternalAgentTextPart(content).text })
      switch (result.kind) {
        case "accepted":
          this.trackDelivered(source, { record, batch, content, dispatchedAt })
          log("[monitor] Handed monitor output to the host's notice queue:", fields)
          return true
        case "direct":
          return "direct"
        case "retry":
          this.scheduleFlush(record.id)
          log("[monitor] Host notice queue did not take monitor output; retrying:", { ...fields, error: result.error })
          return false
        default:
          return result satisfies never
      }
    } catch (error) {
      this.scheduleFlush(record.id)
      log("[monitor] Failed to hand monitor output to the host's notice queue:", { ...fields, error })
      return false
    }
  }

  private requeueBatch(record: MonitorRecord, batch: OutputBatch): void {
    if (this.cancelledMonitors.has(record.id)) return
    const source = this.createSource(record, batch)
    if (this.deliveredSources.has(source)) {
      return
    }

    this.rememberQueuedAt(source)

    const pending = this.pendingOutputs.get(record.id)
    if (pending) {
      pending.record = record
      if (!pending.batches.some((existingBatch) => this.createSource(record, existingBatch) === source)) {
        pending.batches.unshift(batch)
      }
      return
    }

    this.pendingOutputs.set(record.id, { record, batches: [batch] })
  }

  private hasTerminalBatchOverActiveDeferCeiling(pending: PendingMonitorOutput): boolean {
    return pending.batches.some((batch) => this.shouldForceActiveDispatch(pending.record, batch))
  }

  private shouldForceActiveDispatch(record: MonitorRecord, batch: OutputBatch): boolean {
    const maxActiveDeferMs = this.deps.maxActiveDeferMs
    if (maxActiveDeferMs === undefined) {
      return false
    }
    return this.getQueuedAgeMs(this.createSource(record, batch)) >= maxActiveDeferMs
  }

  private rememberQueuedAt(source: string): void {
    if (!this.queuedAtBySource.has(source)) {
      this.queuedAtBySource.set(source, this.now())
    }
  }

  private getQueuedAgeMs(source: string): number {
    const queuedAt = this.queuedAtBySource.get(source)
    return queuedAt === undefined ? 0 : this.now() - queuedAt
  }

  private async isSessionActive(sessionID: string): Promise<boolean> {
    return isOpenCodeSessionActive(this.deps.client, sessionID)
  }

  private async settleAfterSessionIdle(): Promise<void> {
    if (this.deps.settleAfterSessionIdle) {
      await this.deps.settleAfterSessionIdle()
      return
    }
    await settleAfterSessionIdle()
  }

  private dispatchInternalPrompt(
    args: InternalPromptDispatchArgs<PromptAsyncInput>,
  ): Promise<InternalPromptDispatchResult> {
    return (this.deps.dispatchInternalPrompt ?? dispatchInternalPrompt)(args)
  }

  private scheduleFlush(monitorId: string, delayMs = this.deps.pendingRetryMs): void {
    if (this.cancelledMonitors.has(monitorId)) return
    this.deps.scheduleFlush?.(monitorId, delayMs, () => this.flushMonitor(monitorId))
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private trackDelivered(source: string, output: DispatchedMonitorOutput): void {
    this.deliveredSources.add(source)
    this.dispatchedOutputs.set(source, output)
    this.queuedAtBySource.delete(source)
  }

  private createSource(record: MonitorRecord, batch: OutputBatch): string {
    return `monitor-output:${record.id}:batch-${batch.batchSeq}`
  }
}
