import { afterEach, expect, test } from "bun:test"
import { subagentSessions } from "../../features/claude-code-session-state"
import { OwnerWorkAdmissionError, type ReserveOwnerWork } from "../../features/running-jobs/owner-idle"
import { awaitWithinTestBudget } from "../../../../../test-support/test-deadline"
import { createRuntimeFallbackHook } from "./hook"
import { installRuntimeFallbackTestClock, restoreRuntimeFallbackTestClock } from "./test-timeout-clock.test-support"
import type { RuntimeFallbackOptions } from "./types"

const sessionID = "session-watchdog-owner"
const primaryModel = "openai/gpt-5.4"
const agent = "oracle"
const retryDelay = 10_000

function fixture(reserveOwnerWork: ReserveOwnerWork, options: RuntimeFallbackOptions = {}) {
  const aborts: string[] = []
  const prompts: string[] = []
  const pause: { abort?: () => Promise<void>; prompt?: () => Promise<void> } = {}
  const hookOptions = {
    config: { enabled: true, notify_on_fallback: false, first_prompt_timeout_seconds: 1 },
    pluginConfig: { agents: { [agent]: { fallback_models: ["openai/gpt-5.5", "openai/gpt-5.6"] } } },
    session_timeout_ms: retryDelay,
    ...options,
    reserveOwnerWork,
  }
  const hook = createRuntimeFallbackHook(
    {
      directory: "/test/dir",
      client: {
        session: {
          async abort({ path }) {
            aborts.push(path.id)
            await pause.abort?.()
            return {}
          },
          messages: async () => ({ data: [] }),
          async promptAsync({ body }) {
            prompts.push(`${body.model.providerID}/${body.model.modelID}`)
            await pause.prompt?.()
            return {}
          },
        },
        tui: { showToast: async () => ({}) },
      },
    },
    hookOptions,
  )
  return { hook, aborts, prompts, pause }
}

const created = { type: "session.created", properties: { info: { id: sessionID, model: primaryModel, agent } } }
const progress = { type: "message.part.updated", properties: { part: { sessionID, type: "text" } } }
const userMessage = {
  type: "message.updated",
  properties: { info: { sessionID, role: "user", model: primaryModel, agent } },
}
const retryableError = {
  type: "session.error",
  properties: { sessionID, error: { name: "RateLimitError", message: "429 rate limit" }, agent },
}

function owners(onRelease?: (id: number) => void) {
  let serial = 0
  const active = new Set<number>()
  const releases: Array<{ id: number; remaining: number[] }> = []
  const reserve: ReserveOwnerWork = () => {
    const id = ++serial
    active.add(id)
    return {
      [Symbol.dispose]() {
        if (!active.delete(id)) throw new Error(`Duplicate release of watchdog hold ${id}`)
        releases.push({ id, remaining: [...active] })
        onRelease?.(id)
      },
    }
  }
  return { reserve, active, releases }
}

afterEach(() => {
  subagentSessions.delete(sessionID)
  restoreRuntimeFallbackTestClock()
})

test.each(["held", "closed"] as const)("first-prompt watchdog denies %s admission before arming", async (kind) => {
  const clock = installRuntimeFallbackTestClock(0)
  subagentSessions.add(sessionID)
  const denied = new OwnerWorkAdmissionError(kind)
  let sealed = true
  const owner = owners()
  const { hook, aborts, prompts } = fixture(() => {
    if (sealed) throw denied
    return owner.reserve()
  })
  try {
    await hook.event({ event: created })
    await expect(hook.event({ event: userMessage })).rejects.toBe(denied)
    await clock.advanceBy(1_000)
    expect(aborts).toEqual([])
    expect(prompts).toEqual([])

    sealed = false
    await hook.event({ event: userMessage })
    expect([...owner.active]).toEqual([1])
    await hook.event({ event: progress })
    await hook.event({ event: progress })
    await clock.advanceBy(1_000)
    expect(aborts).toEqual([])
    expect(owner.releases).toEqual([{ id: 1, remaining: [] }])
  } finally {
    hook.dispose?.()
  }
})

test("a denied fallback rearm leaves the original timer and rearm throttle untouched", async () => {
  const owner = owners()
  const denied = new OwnerWorkAdmissionError("held")
  let sealed = false
  const { hook, aborts, prompts } = fixture(() => {
    if (sealed) throw denied
    return owner.reserve()
  })
  const clock = installRuntimeFallbackTestClock(0)
  try {
    await hook.event({ event: created })
    await hook.event({ event: retryableError })
    expect(prompts).toEqual(["openai/gpt-5.5"])

    sealed = true
    await expect(hook.event({ event: progress })).rejects.toBe(denied)
    expect([...owner.active]).toEqual([2])
    expect(owner.releases).toEqual([{ id: 1, remaining: [2] }])

    sealed = false
    await hook.event({ event: progress })
    await clock.invokeCancelledWithDelay(retryDelay)
    expect(aborts).toEqual([])
    expect([...owner.active]).toEqual([3])
    await hook.event({ event: { type: "session.deleted", properties: { sessionID } } })
    await clock.advanceBy(retryDelay)
    expect(prompts).toEqual(["openai/gpt-5.5"])
    expect(owner.releases).toEqual([
      { id: 1, remaining: [2] },
      { id: 2, remaining: [3] },
      { id: 3, remaining: [] },
    ])
  } finally {
    hook.dispose?.()
  }
})

test.each([false, true])(
  "disabled or zero watchdogs do not reserve (runtime fallback enabled: %s)",
  async (enabled) => {
    const clock = installRuntimeFallbackTestClock(0)
    subagentSessions.add(sessionID)
    const owner = owners()
    const { hook, aborts, prompts } = fixture(owner.reserve, {
      config: { enabled, first_prompt_timeout_seconds: enabled ? 0 : 1 },
      session_timeout_ms: enabled ? 0 : retryDelay,
    })
    try {
      await hook.event({ event: created })
      await hook.event({ event: userMessage })
      await hook.event({ event: retryableError })
      await clock.advanceBy(retryDelay)
      expect(aborts).toEqual([])
      expect(prompts).toEqual(enabled ? ["openai/gpt-5.5"] : [])
      expect(owner.releases).toEqual(enabled ? [{ id: 1, remaining: [] }] : [])
      expect([...owner.active]).toEqual([])
    } finally {
      hook.dispose?.()
    }
  },
)

test("fallback expiry retains its exact hold during abort, retry and an event rearm", async () => {
  const owner = owners()
  const { hook, aborts, prompts, pause } = fixture(owner.reserve)
  const abortEntered = Promise.withResolvers<void>()
  const finishAbort = Promise.withResolvers<void>()
  const retryEntered = Promise.withResolvers<void>()
  const finishRetry = Promise.withResolvers<void>()
  const enteredAbort = awaitWithinTestBudget(abortEntered.promise, "watchdog abort")
  const enteredRetry = awaitWithinTestBudget(retryEntered.promise, "watchdog retry")
  const clock = installRuntimeFallbackTestClock(0)
  let expiry: Promise<void> | undefined
  try {
    await hook.event({ event: created })
    await hook.event({ event: retryableError })
    expect(prompts).toEqual(["openai/gpt-5.5"])
    expect([...owner.active]).toEqual([2])

    await hook.event({ event: progress })
    expect(owner.releases).toEqual([
      { id: 1, remaining: [2] },
      { id: 2, remaining: [3] },
    ])

    pause.abort = async () => {
      abortEntered.resolve()
      await finishAbort.promise
    }
    pause.prompt = async () => {
      retryEntered.resolve()
      await finishRetry.promise
    }
    expiry = clock.advanceBy(retryDelay)
    await Promise.race([enteredAbort, expiry])
    expect(aborts).toEqual([sessionID])
    expect([...owner.active]).toEqual([3])

    await hook.event({ event: progress })
    expect([...owner.active]).toEqual([3, 4])
    finishAbort.resolve()
    await Promise.race([enteredRetry, expiry])
    expect(prompts).toEqual(["openai/gpt-5.5", "openai/gpt-5.6"])
    // The send holds 5, and its new watchdog hold 6 has replaced 4.
    expect([...owner.active]).toEqual([3, 5, 6])

    hook.dispose?.()
    hook.dispose?.()
    expect([...owner.active]).toEqual([3, 5])
    finishRetry.resolve()
    await expiry
    expect(owner.releases.slice(-3)).toEqual([
      { id: 6, remaining: [3, 5] },
      { id: 5, remaining: [3] },
      { id: 3, remaining: [] },
    ])
  } finally {
    hook.dispose?.()
    for (const latch of [abortEntered, finishAbort, retryEntered, finishRetry]) latch.resolve()
    await expiry
    await Promise.all([enteredAbort, enteredRetry])
  }
})

test("first-prompt watchdog holds its SDK send after the prompt gate times out", async () => {
  subagentSessions.add(sessionID)
  const sdkReleased = Promise.withResolvers<void>()
  const owner = owners((id) => {
    if (id === 2) sdkReleased.resolve()
  })
  const { hook, aborts, prompts, pause } = fixture(owner.reserve, { session_timeout_ms: 0 })
  const sendEntered = Promise.withResolvers<void>()
  const finishSend = Promise.withResolvers<void>()
  const enteredSend = awaitWithinTestBudget(sendEntered.promise, "first-prompt SDK send")
  const releasedSend = awaitWithinTestBudget(sdkReleased.promise, "first-prompt SDK hold release")
  const clock = installRuntimeFallbackTestClock(0)
  let expiry: Promise<void> | undefined
  try {
    pause.prompt = async () => {
      sendEntered.resolve()
      await finishSend.promise
    }
    await hook.event({ event: created })
    await hook.event({ event: userMessage })
    expiry = clock.advanceBy(1_000)
    await Promise.race([enteredSend, expiry])
    expect(aborts).toEqual([sessionID])
    expect(prompts).toEqual(["openai/gpt-5.5"])
    expect([...owner.active]).toEqual([1, 2])

    await clock.advanceBy(30_000)
    await expiry
    expect([...owner.active]).toEqual([2])

    hook.dispose?.()
    expect([...owner.active]).toEqual([2])
    finishSend.resolve()
    await releasedSend
    expect(owner.releases).toEqual([
      { id: 1, remaining: [2] },
      { id: 2, remaining: [] },
    ])
  } finally {
    hook.dispose?.()
    for (const latch of [sendEntered, finishSend, sdkReleased]) latch.resolve()
    await expiry
    await Promise.all([enteredSend, releasedSend])
  }
})
