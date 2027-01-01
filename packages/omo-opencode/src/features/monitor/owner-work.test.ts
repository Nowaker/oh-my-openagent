import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { InternalPromptDispatchResult } from "@oh-my-opencode/utils/prompt-async-gate/types"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { MonitorManager, type MonitorManagerDeps } from "./manager"
import { MonitorOutputInjector } from "./output-injector"
import { MONITOR_EXPIRED_SIGNAL } from "./process"

const outputRoots: string[] = []

afterEach(() => {
  for (const root of outputRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function createHarness(options: {
  readonly admissionError?: Error
  readonly spawnError?: Error
  readonly setupError?: Error
  readonly deferPromptContext?: boolean
} = {}) {
  const publicExit = Promise.withResolvers<{ code: number | null; signal: string | null }>()
  const reaped = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const retryScheduled = Promise.withResolvers<void>()
  const dispatchStarted = Promise.withResolvers<void>()
  const dispatch = Promise.withResolvers<InternalPromptDispatchResult>()
  const contextStarted = Promise.withResolvers<void>()
  const contextReady = Promise.withResolvers<void>()
  const killCalls: string[] = []
  const dispatches: string[] = []
  const retryMs = 25
  const timers = new Map<number, { readonly run: () => void; readonly ms: number }>()
  const outputRoot = mkdtempSync(join(tmpdir(), "monitor-owner-work-"))
  outputRoots.push(outputRoot)
  let nextTimerId = 1
  let spawns = 0
  let holds = 0
  let parentActive = true
  const deps: MonitorManagerDeps = {
    outputRoot,
    spawnMonitoredProcess() {
      spawns++
      if (options.spawnError) throw options.spawnError
      return {
        kill(signal = "SIGTERM") {
          killCalls.push(signal)
        },
        exited: publicExit.promise,
        reaped: reaped.promise,
        stdout: new ReadableStream<Uint8Array>(),
        stderr: new ReadableStream<Uint8Array>(),
      }
    },
    createInjector(_record, scheduleFlush) {
      if (options.setupError) throw options.setupError
      return new MonitorOutputInjector({
        client: { session: { status: async () => ({ data: { parent: { type: parentActive ? "busy" : "idle" } } }) } },
        directory: outputRoot,
        pendingRetryMs: retryMs,
        acceptedMessageSkewMs: 0,
        userMessageInProgressWindowMs: 0,
        postDispatchHoldMs: 1,
        settleAfterSessionIdle: async () => {},
        resolvePromptContext: async () => {
          contextStarted.resolve()
          if (options.deferPromptContext) await contextReady.promise
          return {}
        },
        dispatchInternalPrompt: async ({ source }) => {
          dispatches.push(source)
          dispatchStarted.resolve()
          return dispatch.promise
        },
        scheduleFlush,
      })
    },
    scheduler: {
      setTimer(run, ms) {
        const id = nextTimerId++
        timers.set(id, { run, ms })
        if (ms === retryMs) retryScheduled.resolve()
        return id
      },
      clearTimer(id) {
        if (typeof id === "number") timers.delete(id)
      },
      now: () => 0,
    },
    registerManagerForCleanup: () => {},
    unregisterManagerForCleanup: () => {},
    log: () => {},
  }
  const managerOptions = {
    pluginContext: unsafeTestValue<ConstructorParameters<typeof MonitorManager>[0]["pluginContext"]>({
      client: {}, directory: outputRoot,
    }),
    deps,
    reserveOwnerWork(): Disposable {
      if (options.admissionError) throw options.admissionError
      holds++
      return {
        [Symbol.dispose]() {
          holds--
          released.resolve()
        },
      }
    },
  }
  const manager = new MonitorManager(managerOptions)
  return {
    manager, killCalls, dispatches, outputRoot,
    get spawns() { return spawns },
    get holds() { return holds },
    timers, publicExit, reaped, released, retryScheduled, dispatchStarted, dispatch, contextStarted, contextReady,
    start: () => manager.start({ command: "watch", parentSessionId: "parent" }),
    runRetry() {
      const entry = [...timers].find(([, timer]) => timer.ms === retryMs)
      if (!entry) throw new Error("Expected the terminal flush to schedule a retry")
      parentActive = false
      timers.delete(entry[0])
      entry[1].run()
    },
    async cleanup() {
      publicExit.resolve({ code: 0, signal: null })
      reaped.resolve()
      dispatch.resolve({ status: "dispatched", response: {} })
      contextReady.resolve()
      await manager.shutdown()
    },
  }
}

test("sealed admission refuses monitor start without spawning, writing output, or arming a flush", async () => {
  const denial = new Error("owner sealed")
  const harness = createHarness({ admissionError: denial })
  try {
    await expect(harness.start()).rejects.toBe(denial)
    expect(harness.spawns).toBe(0)
    expect(existsSync(join(harness.outputRoot, "omo-monitor"))).toBe(false)
    expect(harness.timers.size).toBe(0)
    expect(harness.manager.list("parent")).toEqual([])
  } finally {
    await harness.cleanup()
  }
})

test("stopped and deleted monitors still count until the killed child is reaped", async () => {
  const harness = createHarness()
  try {
    const record = await harness.start()
    expect(harness.holds).toBe(1)
    expect(harness.manager.countOwnerWork()).toBe(1)
    expect(harness.manager.listRunning().map(({ id }) => id)).toEqual([record.id])

    await harness.manager.stopSessionMonitors("parent")
    expect(harness.killCalls).toEqual(["SIGTERM"])
    expect(harness.manager.list("parent")).toEqual([])
    expect(harness.manager.countOwnerWork()).toBe(1)
    expect(harness.holds).toBe(1)

    await harness.cleanup()
    expect(harness.manager.countOwnerWork()).toBe(0)
    expect(harness.holds).toBe(0)
  } finally {
    await harness.cleanup()
  }
})

test("a spawn failure without a child releases admission before rejecting start", async () => {
  const spawnError = new Error("spawn failed")
  const harness = createHarness({ spawnError })
  try {
    await expect(harness.start()).rejects.toBe(spawnError)
    expect(harness.spawns).toBe(1)
    expect(harness.holds).toBe(0)
    expect(harness.manager.countOwnerWork()).toBe(0)
  } finally {
    await harness.cleanup()
  }
})

test("failed setup after spawn kills the child and keeps the admission until reaped", async () => {
  const setupError = new Error("injector creation failed")
  const harness = createHarness({ setupError })
  try {
    await expect(harness.start()).rejects.toBe(setupError)
    expect(harness.killCalls).toEqual(["SIGTERM"])
    expect(existsSync(join(harness.outputRoot, "omo-monitor"))).toBe(false)
    expect(harness.manager.list("parent")).toEqual([])
    expect(harness.manager.countOwnerWork()).toBe(1)
    expect(harness.holds).toBe(1)

    await harness.cleanup()
    expect(harness.manager.countOwnerWork()).toBe(0)
    expect(harness.holds).toBe(0)
  } finally {
    await harness.cleanup()
  }
})

test("concurrent shutdown callers share teardown through actual child reaping", async () => {
  const harness = createHarness()
  try {
    const record = await harness.start()
    const first = harness.manager.shutdown()
    const second = harness.manager.shutdown()
    await Promise.resolve()
    expect(second).toBe(first)
    expect(harness.manager.countOwnerWork()).toBe(1)
    expect(harness.holds).toBe(1)

    harness.reaped.resolve()
    await Promise.all([first, second])
    expect(harness.killCalls).toEqual(["SIGTERM"])
    expect(harness.manager.get(record.id)).toBeUndefined()
    expect(harness.manager.countOwnerWork()).toBe(0)
    expect(harness.holds).toBe(0)
  } finally {
    await harness.cleanup()
  }
})

test.each(["deliver", "cancel"] as const)(
  "terminal owner work survives a busy retry and remains counted during handoff: %s",
  async (outcome) => {
    const harness = createHarness()
    try {
      const record = await harness.start()
      harness.publicExit.resolve({ code: null, signal: MONITOR_EXPIRED_SIGNAL })
      await harness.retryScheduled.promise
      expect(harness.manager.get(record.id)?.signal).toBe(MONITOR_EXPIRED_SIGNAL)
      expect(harness.dispatches).toEqual([])
      expect(harness.manager.countOwnerWork()).toBe(1)

      harness.reaped.resolve()
      await harness.reaped.promise
      expect(harness.manager.countOwnerWork()).toBe(1)
      harness.runRetry()
      await harness.dispatchStarted.promise
      expect(harness.manager.countOwnerWork()).toBe(1)
      expect(harness.holds).toBe(1)

      if (outcome === "cancel") {
        await harness.manager.stopSessionMonitors("parent")
        expect(harness.manager.get(record.id)).toBeUndefined()
        expect(harness.manager.countOwnerWork()).toBe(1)
        harness.dispatch.resolve({ status: "reserved", reservedBy: "another-source" })
      } else {
        harness.dispatch.resolve({ status: "dispatched", response: {} })
      }
      await harness.released.promise
      expect(harness.manager.countOwnerWork()).toBe(0)
      expect(harness.holds).toBe(0)
      expect(harness.dispatches).toEqual([`monitor-output:${record.id}:batch-1`])
      expect(harness.timers.size).toBe(0)
    } finally {
      await harness.cleanup()
    }
  },
)

test("cancelling during prompt preparation releases owner work without sending the batch", async () => {
  const harness = createHarness({ deferPromptContext: true })
  try {
    await harness.start()
    harness.publicExit.resolve({ code: 0, signal: null })
    harness.reaped.resolve()
    await harness.retryScheduled.promise
    harness.runRetry()
    await harness.contextStarted.promise

    await harness.manager.shutdown()
    expect(harness.manager.countOwnerWork()).toBe(0)
    expect(harness.holds).toBe(0)

    harness.contextReady.resolve()
    await harness.contextReady.promise
    await Promise.resolve()
    expect(harness.dispatches).toEqual([])
  } finally {
    await harness.cleanup()
  }
})

test("a finished monitor lists its output as undelivered until the session has it", async () => {
  const harness = createHarness()
  try {
    const record = await harness.start()
    expect(harness.manager.listUndelivered()).toEqual([])

    harness.publicExit.resolve({ code: 0, signal: null })
    harness.reaped.resolve()
    await harness.retryScheduled.promise
    const waiting = harness.manager.listUndelivered()
    expect(waiting).toEqual([{
      id: record.id, parentSessionId: "parent", label: record.id, outputFile: record.outputFile,
      queuedAt: expect.any(Number), notices: [expect.stringContaining("[MONITOR ENDED]")],
    }])

    harness.runRetry()
    await harness.dispatchStarted.promise
    expect(harness.manager.listUndelivered()).toEqual(waiting)

    harness.dispatch.resolve({ status: "dispatched", response: {} })
    await harness.released.promise
    expect(harness.manager.listUndelivered()).toEqual([])
  } finally {
    await harness.cleanup()
  }
})

test("a cancelled monitor owes nothing", async () => {
  const harness = createHarness()
  try {
    const record = await harness.start()
    harness.publicExit.resolve({ code: 0, signal: null })
    await harness.retryScheduled.promise
    await harness.manager.stop(record.id)
    expect(harness.manager.listUndelivered()).toEqual([])
  } finally {
    await harness.cleanup()
  }
})

test("shutdown keeps the output file an undelivered notice names", async () => {
  const harness = createHarness()
  try {
    const record = await harness.start()
    harness.publicExit.resolve({ code: 0, signal: null })
    harness.reaped.resolve()
    await harness.retryScheduled.promise

    await harness.manager.shutdown()
    expect(existsSync(record.outputFile!)).toBe(true)
  } finally {
    await harness.cleanup()
  }
})
