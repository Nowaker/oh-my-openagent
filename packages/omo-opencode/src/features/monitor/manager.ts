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
import { MonitorJob, monitorJobOwner, monitorJobsOf, SHELL_JOB_DIR_ENV } from "./monitor-job"
import { ownerRuns } from "./monitor-job-owner"
import { MonitorOwnerWork } from "./owner-work"
import type { BackgroundItem } from "../background-agent/background-items"
import { MONITOR_EXPIRED_SIGNAL, type MonitoredProcess } from "./process"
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
} from "./types"

export type { MonitorManagerDeps, MonitorManagerOptions }

/** How long after a record could not be written that is tried again. */
const FINISH_AGAIN_MS = 60_000

/** How long a person's stop waits for the process to be gone. It is killed after five seconds. */
const STOP_WAIT_MS = 10_000
/** The least time a command that is taken up late gets to hand over what it printed, and to say how it ended. */
const CATCH_UP_MS = 30_000
/** How long to wait before looking again for a monitor that could not be taken up yet; every further wait is twice as long. */
const ADOPT_RETRY_MS = 5_000
const ADOPT_RETRY_MAX_MS = 60_000
/**
 * The session is told that a monitor failed, and its command is stopped, after this many tries in a row and this long
 * since the first: Vibeterm's shell, which follows it, can be broken for some minutes while Vibeterm is being updated, and
 * a machine that sleeps lets time pass without a try, so the time counts up to the latest failure. A command that is known to have ended needs no such patience.
 */
const TAKE_UPS_MAX = 8
const TAKE_UPS_MS = 30 * 60_000
/** What followed a command for so long was no failed try. */
const STEADY_MS = 60_000
/** How long a shutdown waits for a batch on its way to the session, which would be told again otherwise. */
const HANDOVER_WAIT_MS = 5_000

export class MonitorManager implements MonitorManagerContract {
  private readonly monitors = new Map<MonitorId, InternalMonitorState>()
  private readonly monitorsByParentSession = new Map<string, Set<MonitorId>>()
  private readonly scheduledFlushTimers = new Map<MonitorId, TimerHandle>()
  private readonly adoptRetries = new Map<string, { readonly tries: number; timer: TimerHandle | undefined }>()
  /** Monitors whose session knows the end while their record does not say so yet, and when that is tried again. */
  private readonly unfinished = new Map<MonitorJob, TimerHandle>()
  /** Those of deleted sessions whose stop failed, and when that is tried again. */
  private readonly unstopped = new Map<MonitorId, { readonly stop: () => void | Promise<void>; readonly timer: TimerHandle }>()
  /** How many tries to follow a command failed one after the other, and when the first and the latest one did. */
  private readonly takeUps = new Map<MonitorId, { readonly failed: number; readonly since: number; readonly latest: number }>()
  private readonly endedSessions = new Set<string>()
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
    const owner = await monitorJobOwner(this.options.deps?.jobsRoot)
    if (this.shutdownPromise) throw new Error("Monitor manager is shutting down")
    this.endedSessions.delete(opts.parentSessionId)
    this.assertSessionCapacity(opts.parentSessionId)

    const filterResult = createMonitorFilter(opts.matchPattern, {
      patternMaxLength: this.config.pattern_max_length,
    })
    if (!filterResult.filter) {
      throw new Error(`monitor match pattern rejected: ${filterResult.error ?? "invalid pattern"}`)
    }

    const timeoutMs = resolveMonitorTimeoutMs(opts.timeoutMs, this.config.max_runtime_ms)
    const id = this.createId()
    const job = this.jobOf(id)
    const startedAt = this.scheduler.now()
    const recorded = owner !== undefined && job.create({
      id, sessionID: opts.parentSessionId, command: opts.command, label: opts.label ?? id, startedAt,
      timeoutMs: timeoutMs ?? null, notify: [opts.matchPattern ?? ""],
      outputFile: monitorOutputPath(opts.parentSessionId, id, this.options.deps?.outputRoot), owner,
    })
    return this.run({ id, opts, timeoutMs, startedAt, filter: filterResult.filter, job }, {
      command: opts.command,
      ...(recorded ? { env: { ...process.env, [SHELL_JOB_DIR_ENV]: job.dir } as Record<string, string> } : {}),
      maxRuntimeMs: timeoutMs ?? Number.POSITIVE_INFINITY,
    })
  }

  async adoptSession(sessionId: string, isRetry = false): Promise<void> {
    const waiting = !isRetry && this.adoptRetries.get(sessionId)?.timer !== undefined
    for (const job of monitorJobsOf(sessionId, this.options.deps?.jobsRoot)) {
      if (this.isFollowed(job.id) || !job.waits()) continue
      // After a failure the wait counts, however often its session goes idle meanwhile.
      if (waiting && this.takeUps.has(job.id)) continue
      try {
        await this.adopt(job)
      } catch (error) {
        this.takeUpFailed(job.id)
        this.logger("[monitor] Could not take up a monitor an earlier process left running", { sessionId, monitorId: job.id, error })
      }
    }
    if (!waiting) this.countUnreadable(sessionId)
    this.forgetSettledElsewhere(sessionId)
    if (this.isAnyLeft(sessionId)) this.adoptLater(sessionId)
    else this.stopAdopting(sessionId)
  }

  private isAnyLeft(sessionId: string): boolean {
    return [...(this.monitorsByParentSession.get(sessionId) ?? [])].some((id) => this.monitors.get(id)?.unfollowed)
      || monitorJobsOf(sessionId, this.options.deps?.jobsRoot).some((job) => !this.isFollowed(job.id) && job.waits())
  }

  private isFollowed(id: MonitorId): boolean {
    const state = this.monitors.get(id)
    return state !== undefined && !state.unfollowed
  }

  /** One whose record cannot be read cannot be claimed either: that is a failed try like any other. */
  private countUnreadable(sessionId: string): void {
    if (this.shutdownPromise) return
    for (const id of [...(this.monitorsByParentSession.get(sessionId) ?? [])]) {
      const state = this.monitors.get(id)
      if (!state?.unfollowed || state.job.info() !== undefined || state.job.isSettled()) continue
      this.takeUpFailed(id)
      if (!this.isUnreachable(state.job)) continue
      const { command, label, parentSessionId, mode, timeoutMs, startedAt } = state.record
      try {
        this.run({ id, opts: { command, label, parentSessionId, mode }, timeoutMs, startedAt: startedAt.getTime(), filter: { matches: () => false }, job: state.job },
          { command, unreachable: true, attach: [], maxRuntimeMs: Number.POSITIVE_INFINITY })
      } catch (error) {
        this.logger("[monitor] Could not tell that a monitor failed", { sessionId, monitorId: id, error })
      }
    }
  }

  /** Another process took one up that this one had lost, and told its end. */
  private forgetSettledElsewhere(sessionId: string): void {
    for (const id of this.monitorsByParentSession.get(sessionId) ?? []) {
      const state = this.monitors.get(id)
      if (!state?.unfollowed || !state.job.isSettled()) continue
      state.unfollowed = false
      state.record.status = "stopped"
      this.options.onBackgroundItemsChanged?.(sessionId)
    }
  }

  /** The process before this one can take a while to end, and a session that waits for its monitor does nothing by itself. */
  private adoptLater(sessionId: string, failed = 0): void {
    const last = this.adoptRetries.get(sessionId)
    if (this.shutdownPromise || last?.timer !== undefined) return
    const tries = Math.max((last?.tries ?? 0) + 1, failed)
    const next: { readonly tries: number; timer: TimerHandle | undefined } = { tries, timer: undefined }
    next.timer = this.scheduler.setTimer(() => {
      next.timer = undefined
      void this.adoptSession(sessionId, true)
    }, Math.min(ADOPT_RETRY_MS * 2 ** (tries - 1), ADOPT_RETRY_MAX_MS))
    this.adoptRetries.set(sessionId, next)
  }

  private takeUpFailed(id: MonitorId): number {
    const last = this.takeUps.get(id)
    const failed = (last?.failed ?? 0) + 1
    const latest = this.scheduler.now()
    this.takeUps.set(id, { failed, since: last?.since ?? latest, latest })
    return failed
  }

  private isUnreachable(job: MonitorJob): boolean {
    const tries = this.takeUps.get(job.id)
    return tries !== undefined && tries.failed >= TAKE_UPS_MAX && (job.ended() || tries.latest - tries.since >= TAKE_UPS_MS)
  }

  /**
   * Lets go of a monitor whose command goes on although what followed it is gone: somebody killed that, or it could not do
   * its work. To the session nothing has ended, so nothing is told, and the monitor is taken up again.
   */
  private leaveBehind(state: InternalMonitorState): boolean {
    const { id, parentSessionId } = state.record
    if (state.unreachable || !state.job.goesOn()) return false
    if (this.scheduler.now() - state.followedSince >= STEADY_MS) this.takeUps.delete(id)
    const failed = this.takeUpFailed(id)
    this.logger("[monitor] What followed a monitor's command is gone, and the command is not", { monitorId: id, failed })
    state.unfollowed = true
    this.stopFollowing(state)
    void state.injector.whenDrained(id).then(() => {
      state.job.release()
      this.adoptLater(parentSessionId, failed)
    })
    return true
  }

  private stopAdopting(sessionId: string): void {
    const timer = this.adoptRetries.get(sessionId)?.timer
    if (timer !== undefined) this.scheduler.clearTimer(timer)
    this.adoptRetries.delete(sessionId)
  }

  /** The command goes on where it is; its events go on after the last one that was delivered, and its time limit from its start. */
  private async adopt(job: MonitorJob): Promise<void> {
    const attach = job.attach()
    // One without is of a process that is still at its start, or ended with it: the collector clears that away.
    const info = attach === undefined || this.shutdownPromise ? undefined : await job.claim()
    if (attach === undefined || !info) return
    if (this.shutdownPromise) return job.release()
    // Nothing is to be reported. The collector finishes a stop, and clears it away.
    if (this.endedSessions.has(info.sessionID)) job.stopping("cancelled")
    if (this.endedSessions.has(info.sessionID) || job.isFinished(info)) return job.release()
    const { filter } = createMonitorFilter(info.notify[0], { patternMaxLength: this.config.pattern_max_length })
    // The session is told that it failed, and what still runs of it is stopped as after any end.
    const unreachable = this.isUnreachable(job)
    if (!filter && !unreachable) {
      job.release()
      throw new Error("its pattern is not accepted any more")
    }
    const opts: MonitorStartOpts = { command: info.command, label: info.label, matchPattern: info.notify[0], parentSessionId: info.sessionID }
    this.run({ id: info.id, opts, timeoutMs: info.timeoutMs ?? undefined, startedAt: info.startedAt, filter: filter ?? { matches: () => false }, job }, {
      command: info.command,
      unreachable,
      attach: [...attach, "--skip", String(info.lines.bytes)],
      maxRuntimeMs: info.timeoutMs === null || job.ended() ? Number.POSITIVE_INFINITY : Math.max(CATCH_UP_MS, info.startedAt + info.timeoutMs - this.scheduler.now()),
    })
  }

  private jobOf(id: MonitorId): MonitorJob {
    return new MonitorJob(id, this.options.deps?.jobsRoot)
  }

  private run(
    monitor: Omit<Parameters<MonitorManager["initializeMonitor"]>[0], "monitoredProcess" | "work" | "isTakeUp">,
    command: Omit<Parameters<typeof spawnMonitorProcess>[1], "onExpired"> & { readonly unreachable?: boolean },
  ): MonitorRecord {
    const { id, job } = monitor
    const work = this.ownerWork.begin()
    let monitoredProcess: MonitoredProcess | undefined
    try {
      monitoredProcess = withRecordedEnd(
        command.unreachable
          ? unreachableProcess(job.ended() ? { code: job.exitCode() ?? null, signal: null } : undefined)
          : spawnMonitorProcess(this.options.deps, { ...command, onExpired: () => this.recordExpiry(job) }),
        job,
      )
      const state = this.initializeMonitor({ ...monitor, monitoredProcess, work, isTakeUp: command.attach !== undefined })
      if (command.unreachable) state.unreachable = true
      this.addMonitor(state)
      observeProcessExit(state, this.logger, (parentSessionId) => {
        this.enforceTerminalRetention(parentSessionId, id)
        this.options.onBackgroundItemsChanged?.(parentSessionId)
      }, () => this.scheduler.now(), () => this.leaveBehind(state))
      this.options.onBackgroundItemsChanged?.(monitor.opts.parentSessionId)
      return { ...state.record }
    } catch (error) {
      const failed = (cleanupError: unknown) =>
        this.logger("[monitor] Failed to stop monitor after setup error", { monitorId: id, error: cleanupError })
      try {
        // A command that ran before goes on, and is taken up another time.
        if (!command.attach) job.stopping("cancelled")
      } catch (cleanupError) {
        failed(cleanupError)
      }
      try {
        monitoredProcess?.kill("SIGTERM")
      } catch (cleanupError) {
        failed(cleanupError)
      }
      if (command.attach) job.release()
      else job.settle()
      // Nobody hears of its end any more, which can be a failure.
      monitoredProcess?.exited.catch(() => {})
      throw error
    } finally {
      work.observeProcess(monitoredProcess, id)
    }
  }

  private recordExpiry(job: MonitorJob): void {
    try {
      job.stopping("timeout")
    } catch (error) {
      this.logger("[monitor] The end of a monitor's time could not be written down, so it goes on a little", { monitorId: job.id, error })
      throw error
    }
  }

  countOwnerWork(): number {
    return this.ownerWork.count()
  }

  private initializeMonitor(input: {
    readonly id: MonitorId
    readonly opts: MonitorStartOpts
    readonly timeoutMs: number | undefined
    readonly startedAt: number
    readonly job: MonitorJob
    readonly monitoredProcess: MonitoredProcess
    readonly filter: { matches(text: string): boolean }
    readonly work: ReturnType<MonitorOwnerWork["begin"]>
    readonly isTakeUp: boolean
  }): InternalMonitorState {
    const { id, opts, timeoutMs, startedAt, job, monitoredProcess, filter, work } = input
    const earlier = job.info()
    /* What this process knew of it itself, before it lost the command. */
    const previous = this.monitors.get(id)
    const wake = job.wasLetGo() ? "queue" : earlier?.wake ?? previous?.record.wake
    let outputFile: MonitorOutputFile | undefined
    let injector: MonitorInjector | undefined
    try {
      const ring = new MonitorRingBuffer({ ringMaxLines: this.config.ring_max_lines })
      const batcher = new MonitorBatcher({
        batchMaxLines: this.config.batch_max_lines,
        batchMaxBytes: this.config.batch_max_bytes,
        flushIntervalMs: this.config.flush_interval_ms,
        scheduler: this.scheduler,
        startAfter: Math.max(earlier?.lines.sequence ?? 0, previous?.batcher.lastSequence ?? 0),
      })
      outputFile = new MonitorOutputFile(monitorOutputPath(opts.parentSessionId, id, this.options.deps?.outputRoot))
      const record: MonitorRecord = {
        id,
        command: opts.command,
        label: opts.label ?? id,
        mode: opts.mode ?? "idle",
        parentSessionId: opts.parentSessionId,
        startedAt: new Date(startedAt),
        status: "running",
        counters: ring.getCounters(),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        outputFile: outputFile.path,
        eventsDelivered: earlier?.eventsDelivered ?? previous?.record.eventsDelivered ?? 0,
        ...(wake ? { wake } : {}),
        ...(earlier?.stoppedByPerson ? { stoppedByPerson: true } : {}),
      }
      injector = createMonitorInjector(
        this.options,
        record,
        (monitorId, delayMs, operation) => this.scheduleFlush(monitorId, delayMs, operation),
        (_record, batch) => {
          job.delivered(batch.lines, batch.batchSeq, !batch.stillRunning)
          if (!batch.stillRunning) this.finish(job)
        },
      )
      return createMonitorState({
        record, monitoredProcess, filter, ring, batcher, injector,
        config: this.config,
        logger: this.logger,
        now: () => this.scheduler.now(),
        outputFile,
        job,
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
        // That of a command that goes on is still added to.
        if (!input.isTakeUp) removeMonitorOutputFile(outputFile.path)
      }
      throw error
    }
  }

  /** Until it is on record that the session knows the end, a later process would take the monitor up and tell more. */
  private finish(job: MonitorJob): void {
    if (job.finish()) return void this.unfinished.delete(job)
    if (this.shutdownPromise) return
    this.unfinished.set(job, this.scheduler.setTimer(() => this.finish(job), FINISH_AGAIN_MS))
  }

  /** Of a deleted session: nobody sees this monitor any more, and its command may have no time limit. */
  private stopLater(id: MonitorId, stop: () => void | Promise<void>): void {
    if (this.unstopped.has(id)) return
    const timer = this.scheduler.setTimer(() => {
      this.unstopped.delete(id)
      void this.stopAgain(id, stop).then((stopped) => { if (!stopped && !this.shutdownPromise) this.stopLater(id, stop) })
    }, FINISH_AGAIN_MS)
    this.unstopped.set(id, { stop, timer })
  }

  private async stopAgain(id: MonitorId, stop: () => void | Promise<void>): Promise<boolean> {
    try {
      await stop()
      return true
    } catch (error) {
      this.logger("[monitor] Could not stop a monitor of a deleted session", { monitorId: id, error })
      return false
    }
  }

  /** Nobody has taken it up: the collector ends what is marked so. */
  private async stopLeftBehind(job: MonitorJob): Promise<void> {
    const owner = job.info()?.owner
    if (owner === null || (owner && !(await ownerRuns(owner)))) job.stopping("cancelled")
  }

  async stop(id: MonitorId): Promise<void> {
    const state = this.monitors.get(id)
    if (state) this.stopState(state)
  }

  private stopState(state: InternalMonitorState): void {
    const { id } = state.record

    if ((state.stopped && !state.unfollowed) || state.record.status === "stopped") {
      state.record.status = "stopped"
      return
    }

    // Before its process is told: it leaves a command running that is not meant to stop.
    state.job.stopping("cancelled")
    this.endReporting(state)
    void state.process.reaped.then(() => state.job.settle(), (error) => {
      this.logger("[monitor] A stopped monitor stays on record for whoever finishes the stop", { monitorId: id, error })
      state.job.release()
    })
    this.enforceTerminalRetention(state.record.parentSessionId, id)
    this.options.onBackgroundItemsChanged?.(state.record.parentSessionId)
  }

  private endReporting(state: InternalMonitorState): void {
    state.record.status = "stopped"
    state.unfollowed = false
    this.stopFollowing(state)
  }

  private stopFollowing(state: InternalMonitorState): void {
    const { id } = state.record
    state.stopped = true
    this.clearScheduledFlush(id)
    state.injector.cancelMonitor(id)
    try {
      state.batcher.destroy()
      state.pipeline.stop()
    } finally {
      state.finishOutput()
      state.process.kill("SIGTERM")
    }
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
    const state = this.monitors.get(id)
    if (!state) return undefined
    const { record, job } = state
    if (record.endOffered === "dropped") return undefined
    if (record.endOffered) return { wake: record.endOffered, late: record.endOffered !== wake }
    if (!stop || record.wake === undefined) {
      record.wake = wake
      job.switched(wake)
    }
    return { wake: record.wake, late: false }
  }

  /**
   * Ends a monitor because a person asked. Unlike `stop`, the agent's own, it is reported as any end is, since the agent
   * still waits for events. Undefined for one that is not this session's or has ended; false when it still ran after a while.
   */
  async stopBackgroundItem(sessionId: string, id: MonitorId): Promise<boolean | undefined> {
    const state = this.monitors.get(id)
    if (!state || (state.stopped && !state.unfollowed) || state.record.parentSessionId !== sessionId) return undefined
    if (state.record.status !== "running" && state.record.status !== "starting") return undefined
    // Before its process is told: it leaves a command running that is not meant to stop.
    state.job.stopping("cancelled", true)
    // Only now: without that record nothing stops the monitor, and its later end is its own.
    state.record.stoppedByPerson = true
    let timer: TimerHandle | undefined
    const late = new Promise<false>((resolve) => { timer = this.scheduler.setTimer(() => resolve(false), STOP_WAIT_MS) })
    state.process.kill("SIGTERM")
    try {
      return await Promise.race([state.process.reaped.then(() => state.job.ended(), () => false), late])
    } finally {
      if (timer !== undefined) this.scheduler.clearTimer(timer)
    }
  }

  /** A part of a message in a parent: remembers the one that reports a monitor's end. */
  observePart(sessionId: string, part: unknown): void {
    if (typeof part !== "object" || part === null || !("text" in part) || typeof part.text !== "string") return
    if (!("messageID" in part) || typeof part.messageID !== "string" || !/\[MONITOR (?:ENDED|EXPIRED|FAILED)\]/.test(part.text)) return
    for (const id of this.monitorsByParentSession.get(sessionId) ?? []) {
      const record = this.monitors.get(id)?.record
      if (!record?.endedAt || record.endMessageID || !part.text.includes(`<task-id>${id}</task-id>`)) continue
      record.endMessageID = part.messageID
      this.options.onBackgroundItemsChanged?.(sessionId)
    }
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
      .map((record) => ({ ...record, ...(this.monitors.get(record.id)?.job.survives() ? { survivesRestart: true as const } : {}) }))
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
    this.endedSessions.add(sessionId)
    this.stopAdopting(sessionId)
    const ids = [...(this.monitorsByParentSession.get(sessionId) ?? [])]
    const states = ids.flatMap((id) => this.monitors.get(id) ?? [])
    const stops = await Promise.allSettled(ids.map((id) => this.stop(id)))
    for (const id of ids) {
      this.removeMonitor(id)
    }
    const failures = stops.flatMap((stop) => stop.status === "rejected" ? [stop.reason] : [])
    for (const state of states) if (!state.stopped || state.unfollowed) this.stopLater(state.record.id, () => this.stopState(state))
    for (const job of monitorJobsOf(sessionId, this.options.deps?.jobsRoot)) {
      try {
        await this.stopLeftBehind(job)
      } catch (error) {
        failures.push(error)
        this.stopLater(job.id, () => this.stopLeftBehind(job))
      }
    }
    if (failures.length > 0) throw failures[0]
  }

  handleEvent(event: MonitorManagerEvent): void {
    if (event.type === "session.idle") {
      this.flushSessionMonitors(event.sessionId)
      // The process before this one may only have ended now.
      void this.adoptSession(event.sessionId)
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
    for (const sessionId of [...this.adoptRetries.keys()]) this.stopAdopting(sessionId)
    for (const [job, timer] of this.unfinished) {
      this.scheduler.clearTimer(timer)
      job.finish()
    }
    this.unfinished.clear()
    const unstopped = [...this.unstopped]
    this.unstopped.clear()
    for (const [id, { stop, timer }] of unstopped) {
      this.scheduler.clearTimer(timer)
      await this.stopAgain(id, stop)
    }

    const ids = [...this.monitors.keys()]
    const stops = await Promise.allSettled(ids.map(async (id) => this.leaveToNext(id) ?? this.stop(id)))
    for (const id of ids) this.removeMonitor(id)
    await this.ownerWork.waitForShutdown()
    this.unregisterCleanup(this)
    const failure = stops.find((result) => result.status === "rejected")
    if (failure) throw failure.reason
  }

  /**
   * Lets go of a monitor whose command goes on, or whose end the session has not heard of: its next process takes it up.
   * That is once no batch is on its way to the session any more, since the next one would tell those lines again.
   */
  private leaveToNext(id: MonitorId): Promise<void> | undefined {
    const state = this.monitors.get(id)
    if (!state || (state.stopped && !state.unfollowed) || state.job.told || state.job.attach() === undefined) return undefined
    this.endReporting(state)
    // The file belongs to a monitor that goes on.
    delete state.record.outputFile
    const released = state.injector.whenDrained(id).then(() => state.job.release())
    let timer: TimerHandle | undefined
    const late = new Promise<void>((resolve) => { timer = this.scheduler.setTimer(resolve, HANDOVER_WAIT_MS) })
    return Promise.race([released, late]).finally(() => { if (timer !== undefined) this.scheduler.clearTimer(timer) })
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

  private removeMonitor(id: MonitorId): void {
    this.clearScheduledFlush(id)
    this.takeUps.delete(id)
    const state = this.monitors.get(id)
    this.monitors.delete(id)
    if (!state) {
      return
    }
    state.injector.cancelMonitor(id)
    if (state.record.outputFile) removeMonitorOutputFile(state.record.outputFile)
    const ids = this.monitorsByParentSession.get(state.record.parentSessionId)
    if (!ids) {
      return
    }
    ids.delete(id)
    if (ids.size === 0) {
      this.monitorsByParentSession.delete(state.record.parentSessionId)
    }
  }

  /** `newest`: the one that ended just now, which whoever hears of that can still ask about. */
  private enforceTerminalRetention(sessionId: string, newest: MonitorId): void {
    const ids = this.monitorsByParentSession.get(sessionId)
    if (!ids) {
      return
    }
    const ended = [...this.monitors.values()].filter(({ record }) => ids.has(record.id) && this.isTerminalStatus(record.status))
    // An end the session has not taken yet is still on its way.
    const settled = ended.filter(({ record, job }) => record.id !== newest && (record.status === "stopped" || job.told))
    for (const { record } of settled.slice(0, Math.max(0, ended.length - this.config.max_monitors_per_session))) this.removeMonitor(record.id)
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

/** Stands for a command that nothing could be made to follow: the watch ends at once, as its record says or as failed. */
function unreachableProcess(end: Awaited<MonitoredProcess["exited"]> | undefined): MonitoredProcess {
  const nothing = () => new ReadableStream<Uint8Array>({ start: (controller) => controller.close() })
  const exited = end ? Promise.resolve(end) : Promise.reject(new Error("its command could not be followed again"))
  // Whoever waits for it comes a little later.
  exited.catch(() => {})
  return { kill: () => {}, exited, reaped: Promise.resolve(), stdout: nothing(), stderr: nothing() }
}

/** Vibeterm's collector stops one whose time runs out while no process reports it, and after a reboot nobody knows how it ended. */
function withRecordedEnd(monitored: MonitoredProcess, job: MonitorJob): MonitoredProcess {
  return {
    ...monitored,
    exited: monitored.exited.then((result) => {
      const end = job.end()
      if (end === "lost") throw new Error("nothing recorded how its command ended")
      return end === "timeout" ? { code: null, signal: MONITOR_EXPIRED_SIGNAL } : result
    }),
  }
}

export function createMonitorManager(options: MonitorManagerOptions): MonitorManager {
  return new MonitorManager(options)
}
