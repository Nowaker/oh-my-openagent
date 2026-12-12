import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import type { BackgroundManager } from "../../features/background-agent"
import { setMainSession, _resetForTesting } from "../../features/claude-code-session-state"
import { OwnerWorkAdmissionError } from "../../features/running-jobs/owner-idle"
import { DEFAULT_PROMPT_DISPATCH_TIMEOUT_MS, releaseAllPromptAsyncReservationsForTesting } from "../shared/prompt-async-gate"
import { createTodoContinuationEnforcer } from "."
import { COUNTDOWN_SECONDS } from "./constants"

type TimerCallback = (...args: readonly unknown[]) => void
type FakeTimerID = number & ReturnType<typeof setTimeout> & ReturnType<typeof setInterval>

interface FakeTimers {
  readonly advanceBy: (ms: number) => Promise<void>
  readonly restore: () => void
}

function createFakeTimers(): FakeTimers {
  const original = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    dateNow: Date.now,
  }
  const originalNow = Date.now()
  let clockNow = originalNow
  let timerNow = 0
  let nextId = 1
  const timers = new Map<
    number,
    { readonly time: number; readonly callback: TimerCallback; readonly args: readonly unknown[] }
  >()

  const flushMicrotasks = async (): Promise<void> => {
    for (let index = 0; index < 25; index++) {
      await Promise.resolve()
    }
  }

  globalThis.setTimeout = unsafeTestValue<typeof setTimeout>(
    (callback: TimerCallback, delay?: number, ...args: readonly unknown[]) => {
      const id = nextId++
      const normalizedDelay = typeof delay === "number" && Number.isFinite(delay) ? Math.max(delay, 0) : 0
      timers.set(id, { time: timerNow + normalizedDelay, callback, args })
      return unsafeTestValue<FakeTimerID>(id)
    },
  )

  globalThis.clearTimeout = unsafeTestValue<typeof clearTimeout>((id?: number) => {
    if (typeof id === "number") {
      timers.delete(id)
    }
  })

  Date.now = () => clockNow

  return {
    advanceBy: async (ms: number): Promise<void> => {
      const target = timerNow + ms
      let fired = 0
      while (true) {
        const next = Array.from(timers.entries())
          .filter(([, timer]) => timer.time <= target)
          .sort(([, left], [, right]) => left.time - right.time)[0]
        if (!next) {
          break
        }
        if (++fired > 10_000)
          throw new Error("fake clock fired more than 10000 timers in one advance: a timer keeps rescheduling itself")
        const [id, timer] = next
        timers.delete(id)
        timerNow = timer.time
        clockNow = originalNow + timerNow
        timer.callback(...timer.args)
        await flushMicrotasks()
      }
      timerNow = target
      clockNow = originalNow + timerNow
      await flushMicrotasks()
    },
    restore: (): void => {
      globalThis.setTimeout = original.setTimeout
      globalThis.clearTimeout = original.clearTimeout
      Date.now = original.dateNow
    },
  }
}

describe("todo-continuation-enforcer parent wake race", () => {
  type MockPluginInput = Parameters<typeof createTodoContinuationEnforcer>[0]

  let fakeTimers: FakeTimers
  let promptCallCount = 0

  function createMockPluginInput(options: {
    readonly onTodoRead?: () => void
    readonly onPrompt?: () => Promise<void>
    readonly onToast?: () => void
  } = {}): MockPluginInput {
    return unsafeTestValue<MockPluginInput>({
      client: {
        session: {
          messages: async () => ({ data: [] }),
          todo: async () => {
            options.onTodoRead?.()
            return {
              data: [{ id: "todo-1", content: "wait for child result", status: "pending", priority: "high" }],
            }
          },
          promptAsync: async () => {
            promptCallCount += 1
            await options.onPrompt?.()
            return {}
          },
        },
        tui: {
          showToast: async () => {
            options.onToast?.()
            return {}
          },
        },
      },
      directory: "/tmp/test",
    })
  }

  function createBackgroundManager(hasPendingParentWake: (sessionID: string) => boolean): BackgroundManager {
    return unsafeTestValue<BackgroundManager>({
      getTasksByParentSession: () => [],
      hasActiveChildTasks: () => false,
      hasPendingParentWake,
    })
  }

  beforeEach(() => {
    fakeTimers = createFakeTimers()
    releaseAllPromptAsyncReservationsForTesting()
    _resetForTesting()
    promptCallCount = 0
  })

  afterEach(() => {
    fakeTimers.restore()
    releaseAllPromptAsyncReservationsForTesting()
    _resetForTesting()
  })

  test("#given no active child tasks but a parent wake is pending #when parent session idles with incomplete todos #then continuation is not injected", async () => {
    const sessionID = "main-pending-parent-wake"
    setMainSession(sessionID)
    const hook = createTodoContinuationEnforcer(createMockPluginInput(), {
      backgroundManager: createBackgroundManager((candidateSessionID) => candidateSessionID === sessionID),
    })

    await hook.handler({
      event: { type: "session.idle", properties: { sessionID } },
    })
    await fakeTimers.advanceBy(3000)

    expect(promptCallCount).toBe(0)
  })

  test("#given parent wake becomes pending during countdown #when injection rechecks child work #then continuation is not injected", async () => {
    const sessionID = "main-pending-parent-wake-during-countdown"
    setMainSession(sessionID)
    let pendingParentWake = false
    const hook = createTodoContinuationEnforcer(createMockPluginInput(), {
      backgroundManager: createBackgroundManager(
        (candidateSessionID) => pendingParentWake && candidateSessionID === sessionID,
      ),
    })

    await hook.handler({
      event: { type: "session.idle", properties: { sessionID } },
    })
    pendingParentWake = true
    await fakeTimers.advanceBy(3000)

    expect(promptCallCount).toBe(0)
  })

  test("#given parent wake becomes pending after todos are refreshed #when injection reaches dispatch #then continuation is not injected", async () => {
    const sessionID = "main-pending-parent-wake-before-dispatch"
    setMainSession(sessionID)
    let pendingParentWake = false
    let todoReads = 0
    const hook = createTodoContinuationEnforcer(
      createMockPluginInput({
        onTodoRead: () => {
          todoReads += 1
          if (todoReads === 2) {
            pendingParentWake = true
          }
        },
      }),
      {
        backgroundManager: createBackgroundManager(
          (candidateSessionID) => pendingParentWake && candidateSessionID === sessionID,
        ),
      },
    )

    await hook.handler({
      event: { type: "session.idle", properties: { sessionID } },
    })
    await fakeTimers.advanceBy(3000)

    expect(todoReads).toBe(2)
    expect(promptCallCount).toBe(0)
  })

  test("sealed owner rejects a new countdown before showing a toast or dispatching", async () => {
    const sessionID = "main-sealed-countdown"
    setMainSession(sessionID)
    let toasts = 0
    const denial = new OwnerWorkAdmissionError("held")
    const options = {
      reserveOwnerWork: () => {
        throw denial
      },
    }
    const hook = createTodoContinuationEnforcer(createMockPluginInput({ onToast: () => toasts++ }), options)
    try {
      const refusal = await hook
        .handler({ event: { type: "session.idle", properties: { sessionID } } })
        .catch((error: unknown) => error)
      await fakeTimers.advanceBy(COUNTDOWN_SECONDS * 1000)
      expect({ refusal, toasts, prompts: promptCallCount }).toEqual({ refusal: denial, toasts: 0, prompts: 0 })
    } finally {
      hook.dispose()
    }
  })

  test("owner work stays held through timer firing, disposal and a timed-out prompt until the prompt settles", async () => {
    const sessionID = "main-in-flight-countdown"
    setMainSession(sessionID)
    const promptEntered = Promise.withResolvers<void>()
    const finishPrompt = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    let holds = 0
    let holdsWhenReadingTodos = 0
    const options = {
      reserveOwnerWork: () => {
        holds++
        return {
          [Symbol.dispose]() {
            holds--
            if (holds === 0) released.resolve()
          },
        }
      },
    }
    const hook = createTodoContinuationEnforcer(
      createMockPluginInput({
        onTodoRead: () => {
          holdsWhenReadingTodos = holds
        },
        onPrompt: () => {
          promptEntered.resolve()
          return finishPrompt.promise
        },
      }),
      options,
    )
    try {
      await hook.handler({ event: { type: "session.idle", properties: { sessionID } } })
      const pending = holds
      await fakeTimers.advanceBy(COUNTDOWN_SECONDS * 1000)
      await promptEntered.promise
      hook.dispose()
      const duringDispatch = holds
      await fakeTimers.advanceBy(DEFAULT_PROMPT_DISPATCH_TIMEOUT_MS)
      const afterDispatchTimeout = holds
      finishPrompt.resolve()
      expect({ pending, holdsWhenReadingTodos, duringDispatch, afterDispatchTimeout }).toEqual({
        pending: 1,
        holdsWhenReadingTodos: 1,
        duringDispatch: 2,
        afterDispatchTimeout: 1,
      })
      await released.promise
      expect(holds).toBe(0)
    } finally {
      finishPrompt.resolve()
      hook.dispose()
      await fakeTimers.advanceBy(0)
    }
  }, 5000)

  test("rescheduling replaces just the old hold, and cancellation releases the replacement", async () => {
    const sessionID = "main-replaced-countdown"
    setMainSession(sessionID)
    let mostRecentHold = 0
    const live = new Set<number>()
    const options = {
      reserveOwnerWork: () => {
        const id = ++mostRecentHold
        live.add(id)
        return {
          [Symbol.dispose]() {
            live.delete(id)
          },
        }
      },
    }
    const hook = createTodoContinuationEnforcer(createMockPluginInput(), options)
    const idle = { event: { type: "session.idle", properties: { sessionID } } }
    try {
      await hook.handler(idle)
      await fakeTimers.advanceBy(500)
      await hook.handler(idle)
      const liveAfterReplacing = Array.from(live)
      await fakeTimers.advanceBy(COUNTDOWN_SECONDS * 1000 - 500)
      const liveWhenOldTimerWouldFire = Array.from(live)
      hook.cancelAllCountdowns()
      await fakeTimers.advanceBy(500)
      expect({ liveAfterReplacing, liveWhenOldTimerWouldFire, live: Array.from(live), prompts: promptCallCount }).toEqual({
        liveAfterReplacing: [2],
        liveWhenOldTimerWouldFire: [2],
        live: [],
        prompts: 0,
      })
    } finally {
      hook.dispose()
    }
  })
})
