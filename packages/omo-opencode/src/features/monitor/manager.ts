import { storedNoticeField } from "@oh-my-opencode/utils/background-notice"
import { registerManagerForCleanup, unregisterManagerForCleanup } from "../background-agent/process-cleanup"
import { log } from "../../shared"
import type { SchedulerDeps, TimerHandle } from "./batcher"
import { MonitorBatcher } from "./batcher"
import { createMonitorFilter } from "./filter"
import {
  DEFAULT_MONITOR_CONFIG,
  createEmptyCounters,
  createMonitorId,
  createRealScheduler,
  resolveMonitorTimeoutMs,
  type InternalMonitorState,
  type MonitorInjector,
  type MonitorManagerDeps,
  type MonitorManagerOptions,
} from "./manager-internals"
import {
  createMonitorInjector,
  createMonitorState,
  observeProcessExit,
  spawnMonitorProcess,
} from "./monitor-state-factory"
import { MonitorRingBuffer } from "./ring-buffer"
import { MonitorOutputFile, monitorOutputPath, removeMonitorOutputFile } from "./output-file"
import { MonitorOwnerWork } from "./owner-work"
import type { BackgroundItem } from "../background-agent/background-items"
import type { MonitoredProcess } from "./process"
import { undeliveredLimit, undeliveredNotices } from "./undelivered"
import type {
  MonitorId,
  MonitorManager as MonitorManagerContract,
  MonitorManagerEvent,
  MonitorOutputQuery,
  MonitorOutputResult,
  MonitorRecord,
  MonitorStartOpts,
  MonitorStatus,
  MonitorWake,
  UndeliveredMonitorOutput,
} from "./types"

export type { MonitorManagerDeps, MonitorManagerOptions }

/** How long a person's stop waits for the process to be gone. It is killed after five seconds. */
const STOP_WAIT_MS = 10_000

export class MonitorManager implements MonitorManagerContract {
  private readonly monitors = new Map<MonitorId, InternalMonitorState>()
  private readonly monitorsByParentSession = new Map<string, Set<MonitorId>>()
  private readonly scheduledFlushTimers = new Map<MonitorId, TimerHandle>()
  private readonly config: typeof DEFAULT_MONITOR_CONFIG
  private readonly scheduler: SchedulerDeps
  private readonly registerCleanup: typeof registerManagerForCleanup
  private readonly unregisterCleanup: typeof unregisterManagerForCleanup
  private readonly logger: typeof log
  private readonly ownerWork: MonitorOwnerWork
  private shutdownPromise: Promise<void> | undefined

  constructor(private readonly options: MonitorManagerOptions) {
    this.config = { ...DEFAULT_MONITOR_CONFIG, ...options.config }
    this.scheduler = options.deps?.scheduler ?? createRealScheduler()
    this.registerCleanup = options.deps?.registerManagerForCleanup ?? registerManagerForCleanup
    this.unregisterCleanup = options.deps?.unregisterManagerForCleanup ?? unregisterManagerForCleanup
    this.logger = options.deps?.log ?? log
    this.ownerWork = new MonitorOwnerWork(options.reserveOwnerWork, this.logger)
    this.registerCleanup(this)
  }

  async start(opts: MonitorStartOpts): Promise<MonitorRecord> {
    if (this.shutdownPromise) throw new Error("Monitor manager is shutting down")
    this.assertSessionCapacity(opts.parentSessionId)

    const filterResult = createMonitorFilter(opts.matchPattern, {
      patternMaxLength: this.config.pattern_max_length,
    })
    if (!filterResult.filter) {
      throw new Error(`monitor match pattern rejected: ${filterResult.error ?? "invalid pattern"}`)
    }

    const timeoutMs = resolveMonitorTimeoutMs(opts.timeoutMs, this.config.max_runtime_ms)
    const work = this.ownerWork.begin()
    let id: MonitorId | undefined
    let monitoredProcess: MonitoredProcess | undefined
    try {
      id = this.createId()
      monitoredProcess = spawnMonitorProcess(this.options.deps, opts.command, timeoutMs ?? Number.POSITIVE_INFINITY)
      const state = this.initializeMonitor({ id, opts, timeoutMs, monitoredProcess, filter: filterResult.filter, work })
      this.addMonitor(state)
      observeProcessExit(state, this.logger, (parentSessionId) => {
        this.enforceTerminalRetention(parentSessionId)
        this.options.onBackgroundItemsChanged?.(parentSessionId)
      }, () => this.scheduler.now())
      this.options.onBackgroundItemsChanged?.(opts.parentSessionId)
      return { ...state.record }
    } catch (error) {
      try {
        monitoredProcess?.kill("SIGTERM")
      } catch (cleanupError) {
        this.logger("[monitor] Failed to stop monitor after setup error", { monitorId: id, error: cleanupError })
      }
      throw error
    } finally {
      work.observeProcess(monitoredProcess, id)
    }
  }

  countOwnerWork(): number {
    return this.ownerWork.count()
  }

  private initializeMonitor(input: {
    readonly id: MonitorId
    readonly opts: MonitorStartOpts
    readonly timeoutMs: number | undefined
    readonly monitoredProcess: MonitoredProcess
    readonly filter: { matches(text: string): boolean }
    readonly work: ReturnType<MonitorOwnerWork["begin"]>
  }): InternalMonitorState {
    const { id, opts, timeoutMs, monitoredProcess, filter, work } = input
    let outputFile: MonitorOutputFile | undefined
    let injector: MonitorInjector | undefined
    try {
      const ring = new MonitorRingBuffer({ ringMaxLines: this.config.ring_max_lines })
      const batcher = new MonitorBatcher({
        batchMaxLines: this.config.batch_max_lines,
        batchMaxBytes: this.config.batch_max_bytes,
        flushIntervalMs: this.config.flush_interval_ms,
        scheduler: this.scheduler,
      })
      outputFile = new MonitorOutputFile(monitorOutputPath(opts.parentSessionId, id, this.options.deps?.outputRoot))
      const record: MonitorRecord = {
        id,
        command: opts.command,
        label: opts.label ?? id,
        mode: opts.mode ?? "idle",
        parentSessionId: opts.parentSessionId,
        startedAt: new Date(this.scheduler.now()),
        status: "running",
        counters: ring.getCounters(),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        outputFile: outputFile.path,
        eventsDelivered: 0,
      }
      injector = createMonitorInjector(
        this.options,
        record,
        (monitorId, delayMs, operation) => this.scheduleFlush(monitorId, delayMs, operation),
      )
      return createMonitorState({
        record, monitoredProcess, filter, ring, batcher, injector,
        config: this.config,
        logger: this.logger,
        now: () => this.scheduler.now(),
        outputFile,
        onOutputFinished: () => {
          this.clearScheduledFlush(id)
          work.finishOutput()
        },
      })
    } catch (error) {
      this.clearScheduledFlush(id)
      injector?.cancelMonitor(id)
      if (injector) void injector.whenDrained(id).then(work.finishOutput)
      else work.finishOutput()
      if (outputFile) {
        outputFile.close()
        removeMonitorOutputFile(outputFile.path)
      }
      throw error
    }
  }

  async stop(id: MonitorId): Promise<void> {
    const state = this.monitors.get(id)
    if (!state) {
      return
    }

    if (state.stopped || state.record.status === "stopped") {
      state.record.status = "stopped"
      return
    }

    state.stopped = true
    state.record.status = "stopped"
    this.clearScheduledFlush(id)
    state.injector.cancelMonitor(id)
    try {
      state.batcher.destroy()
      state.pipeline.stop()
    } finally {
      state.finishOutput()
      state.process.kill("SIGTERM")
    }
    this.enforceTerminalRetention(state.record.parentSessionId)
    this.options.onBackgroundItemsChanged?.(state.record.parentSessionId)
  }

  /** The session's monitors, and the ended ones with the message that holds their last report. */
  listBackgroundItems(sessionId: string): BackgroundItem[] {
    return this.list(sessionId).flatMap((record): BackgroundItem[] => {
      const item = { id: record.id, tool: "monitor", title: record.label, startedAt: record.startedAt.getTime() }
      if (record.status === "running" || record.status === "starting") return [{ ...item, status: "running", wake: record.wake ?? "turn" }]
      if (record.status === "stopped" || record.endOffered === "dropped" || !record.endedAt) return []
      return [{
        ...item,
        status: record.stoppedByPerson ? "cancelled" : record.status === "failed" ? "failed" : "completed",
        endedAt: record.endedAt.getTime(),
        wake: record.endOffered ?? record.wake ?? "turn",
        ...(record.endOffered ? { wakeFixed: true } : {}),
        ...(record.endMessageID ? { resultMessageID: record.endMessageID } : {}),
      }]
    })
  }

  /**
   * The person's choice for every event of a monitor not offered yet. Undefined when it has nothing left to say. With
   * `stop` they are about to stop it, which leaves a choice they made before alone.
   */
  setWake(sessionId: string, id: MonitorId, wake: MonitorWake, stop = false): { wake: MonitorWake; late: boolean } | undefined {
    if (!this.listBackgroundItems(sessionId).some((item) => item.id === id)) return undefined
    const record = this.monitors.get(id)?.record
    if (!record || record.endOffered === "dropped") return undefined
    if (record.endOffered) return { wake: record.endOffered, late: record.endOffered !== wake }
    if (!stop || record.wake === undefined) record.wake = wake
    return { wake: record.wake, late: false }
  }

  /**
   * Ends a monitor because a person asked. Unlike `stop`, the agent's own, it is reported as any end is, since the agent
   * still waits for events. Undefined for one that is not this session's or has ended; false when it still ran after a while.
   */
  async stopBackgroundItem(sessionId: string, id: MonitorId): Promise<boolean | undefined> {
    const state = this.monitors.get(id)
    if (!state || state.stopped || state.record.parentSessionId !== sessionId) return undefined
    if (state.record.status !== "running" && state.record.status !== "starting") return undefined
    state.record.stoppedByPerson = true
    let timer: TimerHandle | undefined
    const late = new Promise<false>((resolve) => { timer = this.scheduler.setTimer(() => resolve(false), STOP_WAIT_MS) })
    state.process.kill("SIGTERM")
    try {
      return await Promise.race([state.process.reaped.then(() => true, () => false), late])
    } finally {
      if (timer !== undefined) this.scheduler.clearTimer(timer)
    }
  }

  /** A part of a message in a parent: remembers the one that reports a monitor's end. */
  observePart(sessionId: string, part: unknown): void {
    if (typeof part !== "object" || part === null || !("text" in part) || typeof part.text !== "string") return
    if (!("messageID" in part) || typeof part.messageID !== "string") return
    const notice = { text: part.text, metadata: "metadata" in part ? part.metadata : undefined }
    if (storedNoticeField(notice, "call") !== "vibeterm_monitor_event" || storedNoticeField(notice, "status") === "running") return
    const record = this.monitors.get(storedNoticeField(notice, "id") ?? "")?.record
    if (record?.parentSessionId !== sessionId || !record.endedAt || record.endMessageID) return
    record.endMessageID = part.messageID
    this.options.onBackgroundItemsChanged?.(sessionId)
  }

  list(sessionId: string): MonitorRecord[] {
    const ids = this.monitorsByParentSession.get(sessionId)
    if (!ids) {
      return []
    }

    return [...ids]
      .map((id) => this.monitors.get(id)?.record)
      .filter((record): record is MonitorRecord => record !== undefined)
      .map((record) => ({ ...record }))
  }

  listRunning(): MonitorRecord[] {
    return [...this.monitors.values()]
      .map((state) => state.record)
      .filter((record) => record.status === "running" || record.status === "starting")
      .map((record) => ({ ...record }))
  }

  listUndelivered(): UndeliveredMonitorOutput[] {
    const owed = [...this.monitors.values()].flatMap(({ record, injector }) => {
      if (record.status !== "exited" && record.status !== "failed") return []
      const undelivered = injector.getUndelivered(record.id)
      return undelivered ? [{ record, ...undelivered }] : []
    })
    return owed.map(({ record, queuedAt, batches }) => {
      const ofSession = owed.filter((other) => other.record.parentSessionId === record.parentSessionId).length
      return {
        id: record.id,
        parentSessionId: record.parentSessionId,
        label: record.label,
        ...(record.outputFile ? { outputFile: record.outputFile } : {}),
        queuedAt,
        notices: undeliveredNotices(record, batches, undeliveredLimit(ofSession)),
      }
    })
  }

  get(id: MonitorId): MonitorRecord | undefined {
    const record = this.monitors.get(id)?.record
    return record ? { ...record } : undefined
  }

  getOutput(id: MonitorId, opts: MonitorOutputQuery): MonitorOutputResult {
    const state = this.monitors.get(id)
    if (!state) {
      return { lines: [], counters: createEmptyCounters() }
    }

    return state.ring.query({ stream: opts.stream ?? "all", since_sequence: opts.since_sequence, limit: opts.limit })
  }

  async stopSessionMonitors(sessionId: string): Promise<void> {
    const ids = [...(this.monitorsByParentSession.get(sessionId) ?? [])]
    await Promise.all(ids.map((id) => this.stop(id)))
    for (const id of ids) {
      this.removeMonitor(id)
    }
  }

  handleEvent(event: MonitorManagerEvent): void {
    if (event.type === "session.idle") {
      this.flushSessionMonitors(event.sessionId)
      return
    }

    if (event.type === "session.deleted") {
      void this.stopSessionMonitors(event.sessionId).catch((error) => {
        this.logger("[monitor] Failed to stop monitors for deleted session", { sessionId: event.sessionId, error })
      })
    }
  }

  shutdown(): Promise<void> {
    this.shutdownPromise ??= Promise.resolve().then(() => this.shutdownMonitors())
    return this.shutdownPromise
  }

  private async shutdownMonitors(): Promise<void> {
    for (const id of [...this.scheduledFlushTimers.keys()]) {
      this.clearScheduledFlush(id)
    }

    const ids = [...this.monitors.keys()]
    // The next process of the session tells it what these printed or that they were lost, and names the output file.
    const reportedNext = new Set([...this.listRunning(), ...this.listUndelivered()].map(({ id }) => id))
    const stops = await Promise.allSettled(ids.map((id) => this.stop(id)))
    for (const id of ids) this.removeMonitor(id, reportedNext.has(id))
    await this.ownerWork.waitForShutdown()
    this.unregisterCleanup(this)
    const failure = stops.find((result) => result.status === "rejected")
    if (failure) throw failure.reason
  }

  private createId(): MonitorId {
    return this.options.deps?.randomId?.() ?? createMonitorId()
  }

  private scheduleFlush(monitorId: string, delayMs: number, operation: () => Promise<void>): void {
    this.clearScheduledFlush(monitorId)
    const timer = this.scheduler.setTimer(() => {
      this.scheduledFlushTimers.delete(monitorId)
      void operation().catch((error) => {
        this.logger("[monitor] Failed to flush monitor output", { monitorId, error })
      })
    }, delayMs)
    this.scheduledFlushTimers.set(monitorId, timer)
  }

  private clearScheduledFlush(monitorId: string): void {
    const timer = this.scheduledFlushTimers.get(monitorId)
    if (timer === undefined) {
      return
    }

    this.scheduler.clearTimer(timer)
    this.scheduledFlushTimers.delete(monitorId)
  }

  private addMonitor(state: InternalMonitorState): void {
    this.monitors.set(state.record.id, state)
    const ids = this.monitorsByParentSession.get(state.record.parentSessionId) ?? new Set<MonitorId>()
    ids.add(state.record.id)
    this.monitorsByParentSession.set(state.record.parentSessionId, ids)
  }

  private assertSessionCapacity(sessionId: string): void {
    const activeCount = [...(this.monitorsByParentSession.get(sessionId) ?? [])]
      .map((id) => this.monitors.get(id)?.record.status)
      .filter((status) => status === "starting" || status === "running").length

    if (activeCount >= this.config.max_monitors_per_session) {
      throw new Error(`max_monitors_per_session reached for session ${sessionId}`)
    }
  }

  private isTerminalStatus(status: MonitorStatus): boolean {
    return status === "stopped" || status === "exited" || status === "failed"
  }

  private removeMonitor(id: MonitorId, keepOutputFile = false): void {
    this.clearScheduledFlush(id)
    const state = this.monitors.get(id)
    this.monitors.delete(id)
    if (!state) {
      return
    }
    state.injector.cancelMonitor(id)
    if (state.record.outputFile && !keepOutputFile) removeMonitorOutputFile(state.record.outputFile)
    const ids = this.monitorsByParentSession.get(state.record.parentSessionId)
    if (!ids) {
      return
    }
    ids.delete(id)
    if (ids.size === 0) {
      this.monitorsByParentSession.delete(state.record.parentSessionId)
    }
  }

  private enforceTerminalRetention(sessionId: string): void {
    const ids = this.monitorsByParentSession.get(sessionId)
    if (!ids) {
      return
    }
    const terminalIds: MonitorId[] = []
    for (const [id, state] of this.monitors) {
      if (ids.has(id) && this.isTerminalStatus(state.record.status)) {
        terminalIds.push(id)
      }
    }
    while (terminalIds.length > this.config.max_monitors_per_session) {
      const oldest = terminalIds.shift()
      if (oldest) {
        this.removeMonitor(oldest)
      }
    }
  }

  private flushSessionMonitors(sessionId: string): void {
    const ids = [...(this.monitorsByParentSession.get(sessionId) ?? [])]
    for (const id of ids) {
      const state = this.monitors.get(id)
      if (!state || state.record.status === "stopped") {
        continue
      }

      void state.injector.flushMonitor(id).catch((error) => {
        this.logger("[monitor] Failed to flush monitor output on session idle", { sessionId, monitorId: id, error })
      })
    }
  }
}

export function createMonitorManager(options: MonitorManagerOptions): MonitorManager {
  return new MonitorManager(options)
}
