import { afterEach, describe, expect, test } from "bun:test"
import type { PluginInput } from "@opencode-ai/plugin"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { captureContinuationPermit } from "../../features/run-continuation-state/host-authority"
import { releaseAllPromptAsyncReservationsForTesting } from "../shared/prompt-async-gate"
import { injectContinuation } from "./continuation-injection"
import { handleSessionIdle } from "./idle-event"
import { createSessionStateStore } from "./session-state"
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
    await handleSessionIdle(args)
    expect(f.toasts()).toBe(1)
    await Bun.sleep(COUNTDOWN_SECONDS * 1000 + 100)
    expect(f.prompts()).toBe(0)
    expect(state.stagnationCount).toBe(0)
    expect(state.awaitingPostInjectionProgressCheck).toBe(true)
    expect(state.lastInjectedAt).toBeUndefined()
    expect(state.consecutiveFailures).toBe(0)

    remind = true
    f.onStatus(() => { remind = true })
    await handleSessionIdle(args)
    remind = false
    await Bun.sleep(COUNTDOWN_SECONDS * 1000 + 100)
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

  test("keeps legacy idle bookkeeping when absent policy is followed by countdown cancellation", async () => {
    const f = fixture()
    const args = { ctx: f.ctx, sessionID: "scoped", sessionStateStore: f.store }
    f.store.trackContinuationProgress("scoped", 1)
    const state = f.store.getState("scoped")
    state.continuationGeneration = "generation"
    state.awaitingPostInjectionProgressCheck = true
    state.lastInjectedAt = Date.now() - FAILURE_RESET_WINDOW_MS - 1000
    state.consecutiveFailures = MAX_CONSECUTIVE_FAILURES
    await handleSessionIdle(args)
    expect(f.toasts()).toBe(1)
    f.store.cancelCountdown("scoped")
    expect(state.consecutiveFailures).toBe(0)
    expect(state.stagnationCount).toBe(1)
    expect(state.awaitingPostInjectionProgressCheck).toBe(false)
    expect(f.prompts()).toBe(0)
  })

  test("unreadable countdown policy followed by a final refusal leaves progress untouched", async () => {
    let decision: unknown = null
    const f = fixture(() => decision)
    const state = f.store.getState("scoped")
    state.continuationGeneration = "generation"
    f.store.trackContinuationProgress("scoped", 1)
    state.awaitingPostInjectionProgressCheck = true
    await handleSessionIdle({ ctx: f.ctx, sessionID: "scoped", sessionStateStore: f.store })
    expect(f.toasts()).toBe(1)
    decision = { version: 1, remind: false, reason: "pending-wake" }
    await Bun.sleep(COUNTDOWN_SECONDS * 1000 + 100)
    expect(f.prompts()).toBe(0)
    expect(state.stagnationCount).toBe(0)
    expect(state.awaitingPostInjectionProgressCheck).toBe(true)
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
