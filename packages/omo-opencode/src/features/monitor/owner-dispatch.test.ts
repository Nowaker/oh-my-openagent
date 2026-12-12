import { expect, test } from "bun:test"
import { dispatchInternalPrompt } from "../../shared/prompt-async-gate"
import { createEmptyCounters } from "./manager-internals"
import { MonitorOutputInjector } from "./output-injector"
import type { MonitorRecord, OutputBatch } from "./types"

test("a monitor dispatch timeout leaves owner work held until the underlying SDK call settles", async () => {
  const sdkStarted = Promise.withResolvers<void>()
  const sdkResult = Promise.withResolvers<object>()
  const released = Promise.withResolvers<void>()
  const retries: number[] = []
  let reservations = 0
  const injector = new MonitorOutputInjector({
    client: {
      session: {
        promptAsync() {
          sdkStarted.resolve()
          return sdkResult.promise
        },
      },
    },
    directory: process.cwd(),
    pendingRetryMs: 25,
    acceptedMessageSkewMs: 0,
    userMessageInProgressWindowMs: 0,
    postDispatchHoldMs: 1,
    settleAfterSessionIdle: async () => {},
    dispatchInternalPrompt: (args) => dispatchInternalPrompt({ ...args, dispatchTimeoutMs: 5 }),
    scheduleFlush: (_, delayMs) => {
      retries.push(delayMs)
    },
    reserveOwnerWork(): Disposable {
      reservations++
      return {
        [Symbol.dispose]() {
          reservations--
          released.resolve()
        },
      }
    },
  })
  const record: MonitorRecord = {
    id: "mon_sdk_timeout",
    label: "sdk timeout",
    command: "watch",
    parentSessionId: "ses_monitor_sdk_timeout",
    mode: "idle",
    startedAt: new Date(0),
    status: "exited",
    counters: createEmptyCounters(),
  }
  const batch: OutputBatch = { monitorId: record.id, batchSeq: 1, lines: [], stillRunning: false }

  try {
    injector.queueBatch(record, batch)
    const flush = injector.flushMonitor(record.id)
    await sdkStarted.promise
    await flush
    expect(injector.getPendingBatches(record.id)).toEqual([batch])
    expect(retries).toEqual([0, 25])

    injector.cancelMonitor(record.id)
    await injector.whenDrained(record.id)
    expect(injector.getPendingBatches(record.id)).toEqual([])
    expect(reservations).toBe(1)

    sdkResult.resolve({})
    await released.promise
    expect(reservations).toBe(0)
    expect(retries).toEqual([0, 25])
  } finally {
    sdkResult.resolve({})
  }
}, 3_000)
