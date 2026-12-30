import { log } from "../../shared"
import type { MonitorBatcher } from "./batcher"
import { LineStream } from "./line-stream"
import type {
  DEFAULT_MONITOR_CONFIG,
  InternalMonitorState,
  MonitorInjector,
  MonitorManagerDeps,
  MonitorManagerOptions,
  MonitorPromptClient,
} from "./manager-internals"
import {
  MONITOR_OUTPUT_ACCEPTED_MESSAGE_SKEW_MS,
  MONITOR_OUTPUT_MAX_ACTIVE_DEFER_MS,
  MONITOR_OUTPUT_PENDING_RETRY_MS,
  MONITOR_OUTPUT_POST_DISPATCH_HOLD_MS,
  MONITOR_OUTPUT_USER_MESSAGE_IN_PROGRESS_WINDOW_MS,
} from "./manager-internals"
import type { MonitorJob } from "./monitor-job"
import { MonitorOutputInjector } from "./output-injector"
import { createMonitorPipeline } from "./pipeline"
import { spawnMonitoredProcess, type MonitoredProcess } from "./process"
import { MonitorRingBuffer } from "./ring-buffer"
import { MonitorRateLimiter } from "./rate-limiter"
import type { MonitorOutputFile } from "./output-file"
import type { MonitorRecord, OutputBatch } from "./types"

interface MonitorStateFactoryInput {
  record: MonitorRecord
  monitoredProcess: MonitoredProcess
  filter: { matches(text: string): boolean }
  ring: MonitorRingBuffer
  batcher: MonitorBatcher
  injector: MonitorInjector
  config: typeof DEFAULT_MONITOR_CONFIG
  logger: typeof log
  now: () => number
  onOutputFinished: () => void
  outputFile?: MonitorOutputFile
  job: MonitorJob
}

export function createMonitorState(input: MonitorStateFactoryInput): InternalMonitorState {
  const { record, monitoredProcess, filter, ring, batcher, injector, config, logger, now, outputFile } = input
  const rateLimiter = new MonitorRateLimiter(now)
  let waitingForOutput = false

  const pipeline = createMonitorPipeline(
    {
      lineStream: {
        stdout: new LineStream({ lineMaxBytes: config.line_max_bytes }),
        stderr: new LineStream({ lineMaxBytes: config.line_max_bytes }),
      },
      filter,
      ring,
      batcher,
      ...(outputFile ? { sink: outputFile } : {}),
      stdoutStart: input.job.info()?.lines.bytes ?? 0,
      remarks: () => input.job.remarks(),
      onLineEnd: (line) => input.job.reached(line),
    },
    {
      stdout: monitoredProcess.stdout,
      stderr: monitoredProcess.stderr,
      log: (error) => logger("[monitor] pipeline error", error),
    },
  )

  const state: InternalMonitorState = {
    record,
    process: monitoredProcess,
    ring,
    batcher,
    pipeline,
    injector,
    finishOutput() {
      if (waitingForOutput) return
      waitingForOutput = true
      void injector.whenDrained(record.id).then(input.onOutputFinished)
    },
    rateLimiter,
    suppressedEvents: 0,
    followedSince: now(),
    stopped: false,
    job: input.job,
  }

  pipeline.onBatch((batch) => {
    if (state.stopped || state.record.status === "stopped") {
      return
    }

    const stillRunning = state.record.status === "running" || state.record.status === "starting"
    // The end of a watch is always reported; a running monitor that prints too fast loses batches to the rate limit.
    if (stillRunning && !state.rateLimiter.tryTake()) {
      state.suppressedEvents += batch.lines.length
      return
    }
    const outputBatch: OutputBatch = {
      ...batch,
      monitorId: state.record.id,
      stillRunning,
      ...(state.suppressedEvents > 0 ? { suppressedEvents: state.suppressedEvents } : {}),
    }
    state.suppressedEvents = 0
    state.record.eventsDelivered += batch.lines.length
    state.record.counters = state.ring.getCounters()
    state.job.queued(batch.batchSeq)
    state.injector.queueBatch(state.record, outputBatch)
  })

  return state
}

export function observeProcessExit(
  state: InternalMonitorState,
  logger: typeof log,
  onTerminal: (parentSessionId: string) => void,
  now: () => number = Date.now,
  /** Whether its command goes on without what followed it, so that nothing has ended. */
  isLeftBehind: () => boolean = () => false,
): void {
  const monitorId = state.record.id
  function finishTerminalOutput(): void {
    try {
      try {
        state.batcher.flushNow({ allowEmpty: true })
      } finally {
        state.batcher.destroy()
        state.pipeline.stop()
      }
      void state.injector.flushMonitor(monitorId).catch((error) => {
        logger("[monitor] Failed to flush terminal monitor output", { monitorId, error })
      })
    } catch (error) {
      state.injector.cancelMonitor(monitorId)
      throw error
    } finally {
      state.finishOutput()
      // Its end is on record until the session has it, which it does not when a shutdown cut this off.
      void Promise.all([state.injector.whenDrained(monitorId), state.process.reaped]).then(
        () => { if (state.job.told) state.job.settle() },
        (error) => {
          logger("[monitor] An ended monitor stays on record", { monitorId, error })
          state.job.release()
        },
      )
      onTerminal(state.record.parentSessionId)
    }
  }

  void state.process.exited.then(
    (result) => {
      if (state.stopped || isLeftBehind()) return
      state.record.status = "exited"
      state.record.endedAt = new Date(now())
      if (result.code !== null) {
        state.record.exitCode = result.code
      }
      if (result.signal !== null) {
        state.record.signal = result.signal
      }
      state.record.counters = state.ring.getCounters()
      finishTerminalOutput()
    },
    (error) => {
      if (state.stopped || isLeftBehind()) return
      state.record.status = "failed"
      state.record.endedAt = new Date(now())
      logger("[monitor] monitored process failed", { monitorId, error })
      finishTerminalOutput()
    },
  ).catch((error) => {
    logger("[monitor] Failed to finalize monitor output", { monitorId, error })
  })
}

export function spawnMonitorProcess(
  deps: MonitorManagerDeps | undefined,
  command: Pick<Parameters<typeof spawnMonitoredProcess>[0], "command" | "attach" | "env" | "maxRuntimeMs" | "onExpired">,
): MonitoredProcess {
  const spawn = deps?.spawnMonitoredProcess ?? spawnMonitoredProcess
  return spawn(
    command,
    {
      setTimer(fn, ms) {
        const timer = setTimeout(fn, ms)
        timer.unref?.()
        return timer
      },
      clearTimer(handle) {
        clearTimeout(handle)
      },
    },
  )
}

export function createMonitorInjector(
  options: MonitorManagerOptions,
  record: MonitorRecord,
  scheduleFlush: (monitorId: string, delayMs: number, operation: () => Promise<void>) => void,
  onDelivered: (record: MonitorRecord, batch: OutputBatch) => void,
): MonitorInjector {
  const { deps, pluginContext, busyParentWakeDelayMs, reserveOwnerWork, onBackgroundItemsChanged } = options
  if (deps?.createInjector) {
    return deps.createInjector(record, scheduleFlush, onDelivered)
  }

  return new MonitorOutputInjector({
    client: pluginContext.client as unknown as MonitorPromptClient,
    directory: pluginContext.directory,
    pendingRetryMs: MONITOR_OUTPUT_PENDING_RETRY_MS,
    acceptedMessageSkewMs: MONITOR_OUTPUT_ACCEPTED_MESSAGE_SKEW_MS,
    userMessageInProgressWindowMs: MONITOR_OUTPUT_USER_MESSAGE_IN_PROGRESS_WINDOW_MS,
    postDispatchHoldMs: MONITOR_OUTPUT_POST_DISPATCH_HOLD_MS,
    maxActiveDeferMs: busyParentWakeDelayMs ?? MONITOR_OUTPUT_MAX_ACTIVE_DEFER_MS,
    ...(reserveOwnerWork ? { reserveOwnerWork } : {}),
    ...(onBackgroundItemsChanged ? { onEndOffered: onBackgroundItemsChanged } : {}),
    scheduleFlush,
    onDelivered,
  })
}
