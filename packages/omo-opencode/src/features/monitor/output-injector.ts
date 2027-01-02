import { createInternalAgentTextPart, isAmbiguousPostDispatchPromptFailure, log, withInternalNoReplyMarker } from "../../shared"
import { readPersonStoppedAt } from "../../hooks/shared/last-turn-messages"
import { isSessionActive as isOpenCodeSessionActive, settleAfterSessionIdle } from "../../shared/session-idle-settle"
import { dispatchInternalPrompt, isInternalPromptDispatchAccepted } from "../../shared/prompt-async-gate"
import type {
  InternalPromptDispatchArgs,
  InternalPromptDispatchResult,
  PromptAsyncInput,
} from "@oh-my-opencode/utils/prompt-async-gate/types"
import {
  DEFAULT_PROMPT_SEMANTIC_DEDUPE_HOLD_MS,
  withDispatchTimeout,
} from "@oh-my-opencode/utils/prompt-async-gate/timing"
import { promptNonAdmissionReason } from "@oh-my-opencode/utils/prompt-async-gate/session-idle-dispatch"
import { formatMonitorBatch } from "./envelope"
import { hostNoticeSink, type HostNoticeSink } from "./host-notice"
import { resolveMonitorParentPromptContext } from "./parent-prompt-context"
import {
  hasAcceptedMessageAfterDispatchedMonitorOutput,
  hasStoredMonitorOutput,
  isUserMessageInProgress,
  latestAssistantTurnBlocksMonitorOutput,
} from "./output-injector-session-inspect"
import type { DispatchedMonitorOutput, MonitorOutputInjectorDeps, PendingMonitorOutput } from "./output-injector-types"
import type { MonitorRecord, MonitorWake, OutputBatch, UndeliveredBatches } from "./types"

const SAME_SOURCE_RETRY_MS = 2_000
/** A refusal can last hours (an undo left open), so the wait between tries doubles up to this. */
const REFUSED_RETRY_MAX_MS = 60_000
/** Above a host's own waits (a busy store, a slow peer). The key is stable, so an answer that comes later is no duplicate. */
const HOST_NOTICE_TIMEOUT_MS = 180_000
/** Batches a session that takes none may have waiting; as many as Vibeterm's inbox joins into one message. */
const MAX_WAITING_BATCHES = 32

type MonitorDispatch = { readonly batch: OutputBatch; handoffStarted: boolean }

export class MonitorOutputInjector {
  private readonly pendingOutputs: Map<string, PendingMonitorOutput> = new Map()
  private readonly dispatchedOutputs: Map<string, DispatchedMonitorOutput> = new Map()
  private readonly settledSources: Set<string> = new Set()
  private readonly queuedAtBySource: Map<string, number> = new Map()
  private readonly refusedRetries = new Map<string, { readonly attempts: number; readonly notBefore: number }>()
  /** Direct prompts that timed out and may still be stored, by source. */
  private readonly unconfirmedPrompts = new Map<string, { readonly output: DispatchedMonitorOutput; readonly until: number }>()
  /** Batches whose handover timed out or threw. The host may hold them already, so only the host is offered them again. */
  private readonly unansweredHandovers = new Set<string>()
  private readonly cancelledMonitors = new Set<string>()
  private readonly inFlightOutputs = new Map<string, Set<MonitorDispatch>>()
  /** What each batch that was offered does, by source: every further try keeps the choice of the first. */
  private readonly offeredWakes = new Map<string, MonitorWake>()
  private readonly drainReceipts = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()

  constructor(private readonly deps: MonitorOutputInjectorDeps) {
    if (deps.postDispatchHoldMs <= 0) {
      throw new Error("MonitorOutputInjector requires a nonzero postDispatchHoldMs")
    }
  }

  queueBatch(record: MonitorRecord, batch: OutputBatch): void {
    if (this.cancelledMonitors.has(record.id)) return
    const source = this.createSource(record.id, batch)
    if (this.settledSources.has(source)) {
      return
    }

    this.rememberQueuedAt(source)

    const pending = this.pendingOutputs.get(record.id)
    if (pending) {
      pending.record = record
      if (!pending.batches.some((existingBatch) => this.createSource(record.id, existingBatch) === source)) {
        this.addWaitingBatch(pending, batch)
      }
    } else {
      this.pendingOutputs.set(record.id, { record, batches: [batch] })
    }

    this.scheduleFlush(record.id, 0)
  }

  private addWaitingBatch(pending: PendingMonitorOutput, batch: OutputBatch): void {
    const last = pending.batches.at(-1)
    // The end of the watch is always reported.
    if (!last || !batch.stillRunning || pending.batches.length < MAX_WAITING_BATCHES) {
      pending.batches.push(batch)
      return
    }
    const suppressedEvents = (last.suppressedEvents ?? 0) + batch.lines.length + (batch.suppressedEvents ?? 0)
    pending.batches[pending.batches.length - 1] = { ...last, suppressedEvents }
    pending.record.eventsDelivered -= batch.lines.length
    this.queuedAtBySource.delete(this.createSource(pending.record.id, batch))
  }

  getPendingBatches(monitorId: string): OutputBatch[] {
    return [...(this.pendingOutputs.get(monitorId)?.batches ?? [])]
  }

  /** What the monitor's session has not been given yet, oldest first, the batch being handed over included. */
  getUndelivered(monitorId: string): UndeliveredBatches | undefined {
    const pending = this.pendingOutputs.get(monitorId)
    const handedOver = [...(this.inFlightOutputs.get(monitorId) ?? [])].map(({ batch }) => batch)
    const batches = [...handedOver, ...(pending?.batches ?? [])]
    if (this.cancelledMonitors.has(monitorId) || batches.length === 0) return undefined
    const queuedAt = batches.map((batch) => this.queuedAtBySource.get(this.createSource(monitorId, batch)) ?? this.now())
    return { queuedAt: Math.min(...queuedAt), batches }
  }

  cancelMonitor(monitorId: string): void {
    this.cancelledMonitors.add(monitorId)
    for (const source of this.offeredWakes.keys()) if (source.startsWith(`monitor-output:${monitorId}:`)) this.offeredWakes.delete(source)
    this.pendingOutputs.delete(monitorId)
    this.refusedRetries.delete(monitorId)
    const inFlight = this.inFlightOutputs.get(monitorId)
    if (inFlight) {
      for (const output of inFlight) {
        if (!output.handoffStarted) inFlight.delete(output)
      }
    }
    this.resolveIfDrained(monitorId)
  }

  /** Whether a batch already waited when a person stopped the session: like any notice from before a Stop, it starts no turn. */
  private async waitedAtStop(sessionID: string, source: string): Promise<boolean> {
    const stoppedAt = await readPersonStoppedAt(this.deps, sessionID)
    return stoppedAt !== undefined && (this.queuedAtBySource.get(source) ?? 0) <= stoppedAt
  }

  /** Reads the person's choice for a batch and fixes it, in one step. Only a Stop still changes it. */
  private offer(record: MonitorRecord, batch: OutputBatch, source: string, waitedAtStop: boolean): MonitorWake {
    const offered = this.offeredWakes.get(source)
    if (offered && !waitedAtStop) return offered
    const wake = waitedAtStop ? "queue" : (record.wake ?? "turn")
    this.offeredWakes.set(source, wake)
    if (!batch.stillRunning) {
      record.endOffered = wake
      this.deps.onEndOffered?.(record.parentSessionId)
    }
    return wake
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
    if (this.mustWait(monitorId, false)) return
    const hasForcedTerminalBatch = this.hasTerminalBatchOverActiveDeferCeiling(pending)
    let sessionActive = await this.isSessionActive(sessionID)
    if (!sessionActive) {
      if (this.mustWait(monitorId, true)) return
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

      const source = this.createSource(pending.record.id, batch)
      if (this.settledSources.has(source)) {
        pending.batches.shift()
        continue
      }

      const forceActiveDispatch = this.shouldForceActiveDispatch(pending.record, batch)
      if (sessionActive && !forceActiveDispatch) {
        this.scheduleFlush(monitorId)
        return
      }

      if (this.mustWait(monitorId, !sessionActive)) return

      pending.batches.shift()
      this.deleteIfDrained(monitorId, pending)

      const inFlight = this.inFlightOutputs.get(monitorId) ?? new Set<MonitorDispatch>()
      const output = { batch, handoffStarted: false }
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

  /**
   * Another flush is handing over an earlier batch, or this one waits for its retry: keep the order. A running turn takes
   * a refused batch at once, but not one the host may hold already.
   */
  private mustWait(monitorId: string, sessionIdle: boolean): boolean {
    if (this.inFlightOutputs.get(monitorId)?.size) {
      this.scheduleFlush(monitorId)
      return true
    }
    const pending = this.pendingOutputs.get(monitorId)
    const next = pending?.batches[0]
    const hostOnly =
      pending !== undefined && next !== undefined && this.unansweredHandovers.has(this.createSource(pending.record.id, next))
    const waitMs = sessionIdle || hostOnly ? (this.refusedRetries.get(monitorId)?.notBefore ?? 0) - this.now() : 0
    if (waitMs <= 0) return false
    this.scheduleFlush(monitorId, waitMs)
    return true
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
    const earlier = await this.settleTimedOutPrompt(record, batch, source)
    if (earlier !== "send") return earlier === "arrived"
    const waitedAtStop = await this.waitedAtStop(sessionID, source)
    if (this.cancelledMonitors.has(record.id)) return false
    const wake = this.offer(record, batch, source, waitedAtStop)
    // A batch that would start a turn goes through the host's queue, which may hold it; a running turn takes it now.
    const host = (this.deps.hostNoticeSink ?? hostNoticeSink)()
    // An older host would start a turn with a queued event, so that one is stored directly, unless the host may have it.
    const sink = wake === "queue" && host?.queues !== true && !this.unansweredHandovers.has(source) ? null : host
    if (sink && (sessionIdle || this.unansweredHandovers.has(source))) {
      const handed = await this.handToHost(sink, record, batch, { source, content, wake, output })
      if (handed !== "direct") return handed
    }
    const promptContext = await (this.deps.resolvePromptContext ?? resolveMonitorParentPromptContext)(
      this.deps.client,
      this.deps.directory,
      sessionID,
    )
    // The turn may have ended while the prompt was prepared; prompting now would start one past the host's queue.
    if (sink && !sessionIdle && !(await this.isSessionActive(sessionID))) {
      const handed = await this.handToHost(sink, record, batch, { source, content, wake, output })
      if (handed !== "direct") return handed
    }
    if (this.cancelledMonitors.has(record.id)) return false
    const dispatchStartedAt = this.now()
    const part = createInternalAgentTextPart(content)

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
        // OpenCode can store a person's Stop after the session went idle.
        shouldDispatch: async () => (wake === "queue" || !(await this.waitedAtStop(sessionID, source))) && !this.cancelledMonitors.has(record.id),
        ...(this.deps.reserveOwnerWork ? { reserveDispatch: this.deps.reserveOwnerWork } : {}),
        input: {
          path: { id: sessionID },
          body: {
            noReply: wake === "queue",
            ...promptContext,
            parts: [wake === "queue" ? withInternalNoReplyMarker(part) : part],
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
        if (isAmbiguousPostDispatchPromptFailure(promptResult)) {
          this.unconfirmedPrompts.set(source, {
            output: { record, batch, content, dispatchedAt: dispatchStartedAt },
            until: this.now() + DEFAULT_PROMPT_SEMANTIC_DEDUPE_HOLD_MS,
          })
        }
        const refusal = promptNonAdmissionReason(promptResult.error)
        if (refusal !== undefined) {
          this.retryRefusedLater(record.id)
          log("[monitor] The session refused monitor output; retrying:", {
            sessionID,
            monitorId: record.id,
            batchSeq: batch.batchSeq,
            refusal,
          })
          return false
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

  /**
   * An earlier prompt with this batch that timed out may be stored late. It is looked for before the batch is sent again
   * by either route, and until its duplicate window is over the batch waits.
   */
  private async settleTimedOutPrompt(record: MonitorRecord, batch: OutputBatch, source: string): Promise<"arrived" | "wait" | "send"> {
    const unconfirmed = this.unconfirmedPrompts.get(source)
    if (!unconfirmed) return "send"
    if (await hasStoredMonitorOutput(this.deps.client, this.deps.directory, record.parentSessionId, unconfirmed.output)) {
      this.trackDelivered(source, unconfirmed.output)
      log("[monitor] Found the monitor output of a prompt that had timed out:", {
        sessionID: record.parentSessionId,
        monitorId: record.id,
        batchSeq: batch.batchSeq,
      })
      return "arrived"
    }
    const waitMs = unconfirmed.until - this.now()
    if (waitMs <= 0) return "send"
    this.refusedRetries.set(record.id, { attempts: 0, notBefore: unconfirmed.until })
    this.scheduleFlush(record.id, waitMs)
    return "wait"
  }

  private async handToHost(
    sink: HostNoticeSink,
    record: MonitorRecord,
    batch: OutputBatch,
    handoff: { readonly source: string; readonly content: string; readonly wake: MonitorWake; readonly output: MonitorDispatch },
  ): Promise<boolean | "direct"> {
    const { source, content, wake, output } = handoff
    const sessionID = record.parentSessionId
    if (this.cancelledMonitors.has(record.id)) return false
    const fields = { sessionID, monitorId: record.id, batchSeq: batch.batchSeq }
    const dispatchedAt = this.now()
    output.handoffStarted = true
    try {
      const result = await withDispatchTimeout(
        sink.deliver({ sessionID, key: source, text: createInternalAgentTextPart(content).text, wake }),
        this.deps.hostNoticeTimeoutMs ?? HOST_NOTICE_TIMEOUT_MS,
        "[monitor] host notice handover",
      )
      switch (result.kind) {
        case "accepted":
          this.trackDelivered(source, { record, batch, content, dispatchedAt })
          log("[monitor] Handed monitor output to the host's notice queue:", fields)
          return true
        case "direct":
          this.unansweredHandovers.delete(source)
          return "direct"
        case "retry":
          this.retryRefusedLater(record.id)
          log("[monitor] Host notice queue did not take monitor output; retrying:", { ...fields, error: result.error })
          return false
        case "drop":
          this.settleSource(record.id, source)
          if (!batch.stillRunning) record.endOffered = "dropped"
          log("[monitor] Dropped monitor output the host will never take:", {
            ...fields,
            code: result.code,
            error: result.error,
          })
          return true
        default:
          return result satisfies never
      }
    } catch (error) {
      this.unansweredHandovers.add(source)
      this.retryRefusedLater(record.id)
      log("[monitor] Failed to hand monitor output to the host's notice queue:", { ...fields, error })
      return false
    }
  }

  private retryRefusedLater(monitorId: string): void {
    if (this.cancelledMonitors.has(monitorId)) return
    const attempts = (this.refusedRetries.get(monitorId)?.attempts ?? 0) + 1
    const delayMs = Math.min(this.deps.pendingRetryMs * 2 ** (attempts - 1), REFUSED_RETRY_MAX_MS)
    this.refusedRetries.set(monitorId, { attempts, notBefore: this.now() + delayMs })
    this.scheduleFlush(monitorId, delayMs)
  }

  private requeueBatch(record: MonitorRecord, batch: OutputBatch): void {
    if (this.cancelledMonitors.has(record.id)) return
    const source = this.createSource(record.id, batch)
    if (this.settledSources.has(source)) {
      return
    }

    this.rememberQueuedAt(source)

    const pending = this.pendingOutputs.get(record.id)
    if (pending) {
      pending.record = record
      if (!pending.batches.some((existingBatch) => this.createSource(record.id, existingBatch) === source)) {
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
    return this.getQueuedAgeMs(this.createSource(record.id, batch)) >= maxActiveDeferMs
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
    this.settleSource(output.record.id, source)
    this.dispatchedOutputs.set(source, output)
  }

  private settleSource(monitorId: string, source: string): void {
    this.settledSources.add(source)
    this.offeredWakes.delete(source)
    this.queuedAtBySource.delete(source)
    this.unconfirmedPrompts.delete(source)
    this.unansweredHandovers.delete(source)
    this.refusedRetries.delete(monitorId)
  }

  private createSource(monitorId: string, batch: OutputBatch): string {
    return `monitor-output:${monitorId}:batch-${batch.batchSeq}`
  }
}
