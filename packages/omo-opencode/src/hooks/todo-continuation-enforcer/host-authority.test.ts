import { afterEach, describe, expect, spyOn, test } from "bun:test"
import type { PluginInput } from "@opencode-ai/plugin"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { captureContinuationPermit } from "../../features/run-continuation-state/host-authority"
import { releaseAllPromptAsyncReservationsForTesting } from "../shared/prompt-async-gate"
import { injectContinuation } from "./continuation-injection"
import { handleSessionIdle } from "./idle-event"
import { createSessionStateStore } from "./session-state"
import { handleNonIdleEvent } from "./non-idle-events"
import * as logger from "../../shared/logger"
import { COUNTDOWN_SECONDS, FAILURE_RESET_WINDOW_MS, MAX_CONSECUTIVE_FAILURES } from "./constants"

const key = "__vibetermContinuationAuthorityV1"
const originalBridge: unknown = Reflect.get(globalThis, key)
const originalMachine = process.env.VIBETERM_MACHINE_ID
const stores: ReturnType<typeof createSessionStateStore>[] = []
afterEach(() => {
  Reflect.set(globalThis, key, originalBridge)
  if (originalMachine === undefined) delete process.env.VIBETERM_MACHINE_ID
  else process.env.VIBETERM_MACHINE_ID = originalMachine
  stores.splice(0).forEach((store) => store.shutdown())
  releaseAllPromptAsyncReservationsForTesting()
})

function fixture(todoReminder?: () => unknown) {
  let prompts = 0
  let toasts = 0
  let active = true
  let statusObserved: () => void | Promise<void> = () => {}
  const binding = { version: 1, sessionId: "scoped", machineId: "host", generation: "generation", scopeId: "scope" }
  process.env.VIBETERM_MACHINE_ID = "host"
  Reflect.set(globalThis, key, {
    binding: () => (active ? binding : null),
    capture: (_sessionId: string, plan: unknown) => (active ? { binding, plan } : null),
    validate: () => active,
    stop: () => {
      active = false
    },
    freshPlan: () => {
      active = true
    },
    ...(todoReminder ? { todoReminder } : {}),
  })
  const ctx = unsafeTestValue<PluginInput>({
    directory: "/unwritten-continuation-fixture",
    client: {
      tui: {
        showToast: async () => {
          toasts++
        },
      },
      session: {
        todo: async () => ({ data: [{ content: "new task", status: "pending", priority: "high" }] }),
        messages: async () => ({
          data: [
            {
              info: {
                role: "assistant",
                agent: "sisyphus",
                finish: "stop",
                time: { completed: 1 },
                model: { providerID: "openai", modelID: "test" },
              },
              parts: [],
            },
          ],
        }),
        status: async () => {
          await statusObserved()
          return { data: {} }
        },
        promptAsync: async () => {
          prompts++
          return {}
        },
      },
    },
  })
  const store = createSessionStateStore()
  stores.push(store)
  return {
    ctx,
    store,
    prompts: () => prompts,
    toasts: () => toasts,
    pause: () => {
      active = false
    },
    onStatus: (action: () => void | Promise<void>) => {
      statusObserved = action
    },
  }
}

async function finishCountdown(args: Parameters<typeof handleSessionIdle>[0]): Promise<void> {
  const finished = Promise.withResolvers<void>()
  await handleSessionIdle({
    ...args,
    transferOwnerWork: () => ({
      hold: { [Symbol.dispose]: finished.resolve },
      reserveDispatch: () => ({ [Symbol.dispose]: () => {} }),
    }),
  })
  await finished.promise
}

describe("host scoped todo dispatch", () => {
  test("host refusal prevents the countdown and leaves pending progress untouched", async () => {
    const f = fixture(() => ({ version: 1, remind: false, reason: "queued-wake" }))
    f.store.trackContinuationProgress("scoped", 1)
    const state = f.store.getState("scoped")
    state.continuationGeneration = "generation"
    state.awaitingPostInjectionProgressCheck = true
    await handleSessionIdle({ ctx: f.ctx, sessionID: "scoped", sessionStateStore: f.store })
    expect(f.toasts()).toBe(0)
    expect(state.stagnationCount).toBe(0)
    expect(state.awaitingPostInjectionProgressCheck).toBe(true)
  })

  test("a fresh host refusal at dispatch consumes no attempt and a later allowed reminder still sends", async () => {
    let remind = true
    const f = fixture(() => ({ version: 1, remind, reason: "fixture-policy" }))
    f.store.trackContinuationProgress("scoped", 1)
    const args = { ctx: f.ctx, sessionID: "scoped", sessionStateStore: f.store }
    const state = f.store.getState("scoped")
    state.continuationGeneration = "generation"
    state.awaitingPostInjectionProgressCheck = true
    f.onStatus(() => { remind = false })
    await finishCountdown(args)
    expect(f.toasts()).toBeGreaterThan(0)
    expect(f.prompts()).toBe(0)
    expect(state.stagnationCount).toBe(0)
    expect(state.awaitingPostInjectionProgressCheck).toBe(true)
    expect(state.lastInjectedAt).toBeUndefined()
    expect(state.consecutiveFailures).toBe(0)

    remind = true
    let statusChecks = 0
    f.onStatus(() => { remind = ++statusChecks === 2 })
    await finishCountdown(args)
    expect(f.prompts()).toBe(1)
  }, (COUNTDOWN_SECONDS * 2 + 2) * 1000)

  test.each([
    ["missing", undefined],
    ["throwing", () => { throw new Error("fixture failure") }],
    ["malformed", () => ({ version: 1, remind: false })],
  ])("retains dispatch on %s reminder policy", async (_name, policy) => {
    const f = fixture(policy)
    await injectContinuation({
      ctx: f.ctx,
      sessionID: "scoped",
      sessionStateStore: f.store,
      resolvedInfo: { agent: "sisyphus", model: { providerID: "openai", modelID: "test" } },
    })
    expect(f.prompts()).toBe(1)
  })

  test.each([
    ["absent", undefined],
    ["allow", () => ({ version: 1, remind: true, reason: "fixture-policy" })],
    ["unreadable", () => null],
  ])("keeps legacy idle bookkeeping when %s policy is followed by countdown cancellation", async (_name, policy) => {
    const f = fixture(policy)
    const args = { ctx: f.ctx, sessionID: "scoped", sessionStateStore: f.store }
    f.store.trackContinuationProgress("scoped", 1)
    const state = f.store.getState("scoped")
    state.continuationGeneration = "generation"
    state.awaitingPostInjectionProgressCheck = true
    state.lastInjectedAt = Date.now() - FAILURE_RESET_WINDOW_MS - 1000
    state.consecutiveFailures = MAX_CONSECUTIVE_FAILURES
    await handleSessionIdle(args)
    expect(f.toasts()).toBe(1)
    handleNonIdleEvent({
      eventType: "message.updated",
      properties: { info: { sessionID: "scoped", role: "assistant" } },
      sessionStateStore: f.store,
    })
    expect(state.countdownTimer).toBeUndefined()
    expect(state.consecutiveFailures).toBe(0)
    expect(state.stagnationCount).toBe(1)
    expect(state.awaitingPostInjectionProgressCheck).toBe(false)
    expect(state.continuationResponseObserved).toBe(false)
    expect(f.prompts()).toBe(0)
  })

  test("consults the host before an identical reminder can be coalesced", async () => {
    let remind = true
    let refusals = 0
    const f = fixture(() => {
      if (!remind) refusals++
      return { version: 1, remind, reason: "fixture-policy" }
    })
    const args = {
      ctx: f.ctx,
      sessionID: "scoped",
      sessionStateStore: f.store,
      resolvedInfo: { agent: "sisyphus", model: { providerID: "openai", modelID: "test" } },
    }
    await injectContinuation(args)
    const state = f.store.getState("scoped")
    remind = false
    await injectContinuation(args)
    expect(f.prompts()).toBe(1)
    expect(refusals).toBe(1)
    expect(state.lastInjectedAt).toBeUndefined()
  })

  test.each([false, true])("unreadable then refused preserves intervening progress: %s", async (interveningWrite) => {
    let checks = 0
    const f = fixture(() => {
      if (++checks === 1) return null
      if (interveningWrite) f.store.trackContinuationProgress("scoped", 2)
      return { version: 1, remind: false, reason: "pending-wake" }
    })
    const state = f.store.getState("scoped")
    state.continuationGeneration = "generation"
    f.store.trackContinuationProgress("scoped", 1)
    state.awaitingPostInjectionProgressCheck = true
    state.lastInjectedAt = Date.now() - FAILURE_RESET_WINDOW_MS - 1000
    state.consecutiveFailures = MAX_CONSECUTIVE_FAILURES
    await finishCountdown({ ctx: f.ctx, sessionID: "scoped", sessionStateStore: f.store })
    expect(f.toasts()).toBeGreaterThan(0)
    expect(f.prompts()).toBe(0)
    expect(state.lastIncompleteCount).toBe(interveningWrite ? 2 : 1)
    expect(state.stagnationCount).toBe(interveningWrite ? 1 : 0)
    expect(state.awaitingPostInjectionProgressCheck).toBe(!interveningWrite)
    expect(state.consecutiveFailures).toBe(interveningWrite ? 0 : MAX_CONSECUTIVE_FAILURES)
  })

  test("logs an allow-with-warning reason without suppressing the reminder", async () => {
    const f = fixture(() => ({ version: 1, remind: true, warning: true, reason: "rule-unavailable" }))
    using log = spyOn(logger, "log")
    await injectContinuation({
      ctx: f.ctx,
      sessionID: "scoped",
      sessionStateStore: f.store,
      resolvedInfo: { agent: "sisyphus", model: { providerID: "openai", modelID: "test" } },
    })
    expect(f.prompts()).toBe(1)
    expect(log.mock.calls.some(([, data]) => Reflect.get(Object(data), "reason") === "rule-unavailable")).toBe(true)
  })

  test("a refusal while the final pause preflight is outstanding prevents transport", async () => {
    let remind = true
    const f = fixture(() => ({ version: 1, remind, reason: "fixture-policy" }))
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let statusCalls = 0
    f.onStatus(() => {
      if (++statusCalls !== 2) return
      entered.resolve()
      return release.promise
    })
    const pending = injectContinuation({
      ctx: f.ctx,
      sessionID: "scoped",
      sessionStateStore: f.store,
      resolvedInfo: { agent: "sisyphus", model: { providerID: "openai", modelID: "test" } },
    })
    await entered.promise
    remind = false
    release.resolve()
    await pending
    expect(f.prompts()).toBe(0)
  })
  test("preserves native continuation with ordinary VT notes but rejects copied structured policy without its bridge", async () => {
    const f = fixture()
    Reflect.set(globalThis, key, undefined)
    delete process.env.VIBETERM_MACHINE_ID
    let vibeterm: Record<string, unknown> = { notes: [] }
    Reflect.set(f.ctx.client.session, "get", async () => ({ data: { metadata: { vibeterm } } }))
    expect(await captureContinuationPermit(f.ctx, "scoped", { kind: "todos", keys: ["new task"] })).toEqual({
      kind: "native",
    })
    vibeterm = { continuationAuthority: { state: "historical", sessionId: "copied" } }
    expect(await captureContinuationPermit(f.ctx, "scoped", { kind: "todos", keys: ["new task"] })).toBeNull()
  })

  test("does not start a countdown for a session with no local authorization", async () => {
    const f = fixture()
    f.pause()
    await handleSessionIdle({ ctx: f.ctx, sessionID: "scoped", sessionStateStore: f.store })
    expect(f.toasts()).toBe(0)
    expect(f.prompts()).toBe(0)
  })

  test("rejects a captured countdown scope after a diagnostic wake invalidates it", async () => {
    const f = fixture()
    const permit = await captureContinuationPermit(f.ctx, "scoped", { kind: "todos", keys: ["new task"] })
    if (!permit) throw new Error("fixture did not authorize work")
    f.pause()
    await injectContinuation({
      ctx: f.ctx,
      sessionID: "scoped",
      sessionStateStore: f.store,
      continuationPermit: permit,
      resolvedInfo: { agent: "sisyphus", model: { providerID: "openai", modelID: "test" } },
    })
    expect(f.prompts()).toBe(0)
  })

  test("rechecks scope at actual dispatch after the prompt gate observes idle", async () => {
    const f = fixture()
    f.onStatus(f.pause)
    await injectContinuation({
      ctx: f.ctx,
      sessionID: "scoped",
      sessionStateStore: f.store,
      resolvedInfo: { agent: "sisyphus", model: { providerID: "openai", modelID: "test" } },
    })
    expect(f.prompts()).toBe(0)
  })

  test("dispatches an unchanged local authorized plan", async () => {
    const f = fixture()
    await injectContinuation({
      ctx: f.ctx,
      sessionID: "scoped",
      sessionStateStore: f.store,
      resolvedInfo: { agent: "sisyphus", model: { providerID: "openai", modelID: "test" } },
    })
    expect(f.prompts()).toBe(1)
  })

  test("uses the local policy bridge when a bare OpenCode process has no Vibeterm machine environment", async () => {
    const f = fixture()
    delete process.env.VIBETERM_MACHINE_ID
    await injectContinuation({
      ctx: f.ctx,
      sessionID: "scoped",
      sessionStateStore: f.store,
      resolvedInfo: { agent: "sisyphus", model: { providerID: "openai", modelID: "test" } },
    })
    expect(f.prompts()).toBe(1)
  })

  test("rejects a bridge binding that disagrees with an explicitly selected machine", async () => {
    const f = fixture()
    process.env.VIBETERM_MACHINE_ID = "another-host"
    await injectContinuation({
      ctx: f.ctx,
      sessionID: "scoped",
      sessionStateStore: f.store,
      resolvedInfo: { agent: "sisyphus", model: { providerID: "openai", modelID: "test" } },
    })
    expect(f.prompts()).toBe(0)
  })
})
