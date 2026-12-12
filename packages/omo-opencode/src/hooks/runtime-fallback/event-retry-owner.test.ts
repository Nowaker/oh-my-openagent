import { expect, test } from "bun:test"
import { OwnerWorkAdmissionError, type ReserveOwnerWork } from "../../features/running-jobs/owner-idle"
import {
  awaitLateRuntimeFallbackRecoveryDecision,
  openRuntimeFallbackRecoveryClaim,
} from "../../shared/runtime-fallback-recovery"
import { awaitWithinTestBudget } from "../../../../../test-support/test-deadline"
import { createRuntimeFallbackHook } from "./hook"
import { installRuntimeFallbackTestClock } from "./test-timeout-clock.test-support"
import type { RuntimeFallbackPluginInput } from "./types"

const sessionID = "session-direct-fallback-owner"
const primaryModel = "openai/gpt-5.4"
const fallbackModel = "openai/gpt-5.5"
const agent = "oracle"
const errorEvent = {
  type: "session.error",
  properties: { sessionID, model: primaryModel, agent, error: { statusCode: 429, message: "Rate limit" } },
}
const statusEvent = {
  type: "session.status",
  properties: {
    sessionID,
    model: primaryModel,
    agent,
    status: { type: "retry", attempt: 1, message: "Rate limit exceeded [retrying in 5s attempt #1]" },
  },
}
const messageEvent = {
  type: "message.updated",
  properties: {
    info: {
      sessionID,
      agent,
      role: "assistant",
      model: primaryModel,
      error: { name: "APIError", data: { statusCode: 429, message: "You exceeded your current quota." } },
    },
  },
}

function fixture(reserveOwnerWork: ReserveOwnerWork, session: RuntimeFallbackPluginInput["client"]["session"]) {
  return createRuntimeFallbackHook(
    { directory: "/test/dir", client: { session, tui: { showToast: async () => ({}) } } },
    {
      config: { enabled: true, notify_on_fallback: false, first_prompt_timeout_seconds: 0 },
      pluginConfig: { agents: { [agent]: { fallback_models: [fallbackModel] } } },
      session_timeout_ms: 0,
      reserveOwnerWork,
    },
  )
}

const created = { event: { type: "session.created", properties: { info: { id: sessionID, model: primaryModel, agent } } } }

const directRetryEvents = [
  [errorEvent.type, errorEvent, false],
  [statusEvent.type, statusEvent, true],
  [messageEvent.type, messageEvent, true],
] as const

test.each(directRetryEvents)("%s retains the SDK send past the awaited hook timeout", async (_type, event, aborts) => {
  const abortEntered = Promise.withResolvers<void>()
  const finishAbort = Promise.withResolvers<void>()
  const lookupEntered = Promise.withResolvers<void>()
  const finishLookup = Promise.withResolvers<void>()
  const sendEntered = Promise.withResolvers<void>()
  const finishSend = Promise.withResolvers<void>()
  const sendReleased = Promise.withResolvers<void>()
  const awaitingAbort = aborts ? awaitWithinTestBudget(abortEntered.promise, "fallback abort") : undefined
  const awaitingLookup = awaitWithinTestBudget(lookupEntered.promise, "fallback history lookup")
  const awaitingSend = awaitWithinTestBudget(sendEntered.promise, "fallback SDK send")
  const awaitingRelease = awaitWithinTestBudget(sendReleased.promise, "fallback SDK hold release")
  const clock = installRuntimeFallbackTestClock(0)
  const calls: string[] = []
  let holds = 0
  let settled = false
  let handling: Promise<void> | undefined
  const reserve: ReserveOwnerWork = () => {
    holds += 1
    return {
      [Symbol.dispose]() {
        holds -= 1
        sendReleased.resolve()
      },
    }
  }
  const hook = fixture(reserve, {
    async abort() {
      calls.push("abort")
      abortEntered.resolve()
      await finishAbort.promise
      return {}
    },
    async messages() {
      lookupEntered.resolve()
      await finishLookup.promise
      return { data: [] }
    },
    async promptAsync({ body: { model } }) {
      calls.push(`${model.providerID}/${model.modelID}`)
      sendEntered.resolve()
      await finishSend.promise
      return {}
    },
  })

  try {
    await hook.event(created)
    const liveEvent = { ...event }
    if (event === errorEvent) openRuntimeFallbackRecoveryClaim(liveEvent, sessionID)
    const decision = awaitLateRuntimeFallbackRecoveryDecision(liveEvent)
    handling = hook.event({ event: liveEvent }).finally(() => {
      settled = true
    })

    if (awaitingAbort) {
      await Promise.race([awaitingAbort, handling])
      expect(calls).toEqual(["abort"])
      expect(settled).toBe(false)
    }
    finishAbort.resolve()
    await Promise.race([awaitingLookup, handling])
    expect(settled).toBe(false)
    expect(calls).toEqual(aborts ? ["abort"] : [])
    finishLookup.resolve()
    await Promise.race([awaitingSend, handling])
    expect(calls).toEqual(aborts ? ["abort", fallbackModel] : [fallbackModel])

    await clock.advanceBy(30_000)
    await handling
    if (event === errorEvent) expect(await decision).toBe("retry-owned")
    expect(holds).toBe(1)

    finishSend.resolve()
    await awaitingRelease
    expect(holds).toBe(0)
  } finally {
    for (const latch of [abortEntered, finishAbort, lookupEntered, finishLookup, sendEntered, finishSend, sendReleased]) {
      latch.resolve()
    }
    await handling
    hook.dispose?.()
    clock.restore()
    await Promise.all([awaitingAbort, awaitingLookup, awaitingSend, awaitingRelease])
  }
})

test.each(["held", "closed"] as const)("direct retry with %s send admission declines recovery without sending", async (kind) => {
  const denied = new OwnerWorkAdmissionError(kind)
  const sends: unknown[] = []
  const reserve: ReserveOwnerWork = () => {
    throw denied
  }
  const hook = fixture(reserve, {
    abort: async () => ({}),
    messages: async () => ({ data: [] }),
    promptAsync: async (input) => {
      sends.push(input)
      return {}
    },
  })
  const event = { ...errorEvent }
  try {
    await hook.event(created)
    openRuntimeFallbackRecoveryClaim(event, sessionID)
    const decision = awaitLateRuntimeFallbackRecoveryDecision(event)
    await expect(hook.event({ event })).rejects.toBe(denied)
    expect(await decision).toBe("declined")
    expect(sends).toEqual([])
  } finally {
    hook.dispose?.()
  }
})
