import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { BackgroundManager } from "../../features/background-agent"
import { _resetForTesting as resetSessionState } from "../../features/claude-code-session-state"
import { clearBackgroundTaskRegistryForTesting } from "../../features/background-agent/task-registry"
import * as connectedProvidersCache from "../../shared/connected-providers-cache"
import { __resetModelCache } from "../../shared/model-availability"
import * as storageDetection from "../../shared/opencode-storage-detection"
import { releaseAllPromptAsyncReservationsForTesting } from "../../shared/prompt-async-gate"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { runsOnPickedModel } from "./picked-model-record"
import { __resetTimingConfig, __setTimingConfig } from "./timing"
import { createDelegateTask } from "./tools"

const PARENT = "ses_parent"
const TIER = "anthropic-prioritized"
const CATALOG: Record<string, Record<string, string[]>> = {
  openai: { "gpt-6.2-sol": ["high"] },
  anthropic: { "claude-sonnet-5-5": ["medium"], "claude-haiku-5-5": [] },
  [TIER]: { "claude-opus-5-5": ["high"] },
}
const models = <T>(entry: (model: string, variants: object) => T) =>
  Object.entries(CATALOG).map(
    ([id, list]) =>
      [
        id,
        Object.entries(list).map(([model, names]) =>
          entry(model, Object.fromEntries(names.map((name) => [name, {}]))),
        ),
      ] as const,
  )
type Body = {
  readonly model?: {
    readonly providerID?: string
    readonly modelID?: string
    readonly id?: string
    readonly variant?: string
  }
  readonly variant?: string
}
type Sent = { readonly session: string; readonly model: string }

let spies: Array<{ mockRestore(): void }> = []
let manager: BackgroundManager | undefined

beforeEach(() => {
  __resetModelCache()
  resetSessionState()
  __setTimingConfig({
    POLL_INTERVAL_MS: 1,
    MIN_STABILITY_TIME_MS: 0,
    STABILITY_POLLS_REQUIRED: 1,
    WAIT_FOR_SESSION_INTERVAL_MS: 1,
    WAIT_FOR_SESSION_TIMEOUT_MS: 5_000,
  })
  spies = [
    spyOn(storageDetection, "isSqliteBackend").mockReturnValue(true),
    spyOn(connectedProvidersCache, "readConnectedProvidersCache").mockReturnValue(Object.keys(CATALOG)),
    spyOn(connectedProvidersCache, "readProviderModelsCache").mockReturnValue({
      connected: Object.keys(CATALOG),
      models: Object.fromEntries(models((id, variants) => ({ id, variants }))),
      updatedAt: "2026-12-25T00:00:00.000Z",
    }),
  ]
})

afterEach(async () => {
  await manager?.shutdown()
  manager = undefined
  __resetTimingConfig()
  resetSessionState()
  clearBackgroundTaskRegistryForTesting()
  releaseAllPromptAsyncReservationsForTesting()
  for (const spy of spies) spy.mockRestore()
})

/** `task` with the real background manager, on an engine whose children are busy from their prompt until the test ends their turn. */
function createEngine() {
  const created: Sent[] = []
  const prompted: Sent[] = []
  const answered = new Set<string>()
  const waiting = new Map<number, () => void>()
  /** Holds each child's prompt back until it settles; the child is idle without messages meanwhile. */
  const held: { until?: Promise<void>; polled?: () => void } = {}
  /** Runs while the wait reads the whole history for its result, before that read answers. */
  const hooks: { duringFinalRead?: (session: string) => Promise<void> } = {}
  const promptAsync = async ({ path, body }: { path: { id: string }; body: Body }) => {
    if (path.id === PARENT) return {}
    await held.until
    prompted.push({ session: path.id, model: `${body.model?.providerID}/${body.model?.modelID} ${body.variant}` })
    waiting.get(prompted.length)?.()
    return {}
  }
  const historyOf = (session: string) => ({
    data: answered.has(session)
      ? [
          {
            info: { id: `msg_${session}`, role: "assistant", finish: "stop", time: { created: 1, completed: 2 } },
            parts: [{ type: "text", text: `answer of ${session}` }],
          },
        ]
      : [],
  })
  const client = {
    app: { agents: async () => ({ data: [] }) },
    config: {
      get: async () => ({ data: {} }),
      providers: async () => ({
        data: {
          providers: models((model, variants) => [model, { variants }] as const).map(([id, list]) => ({
            id,
            models: Object.fromEntries(list),
          })),
        },
      }),
    },
    session: {
      get: async ({ path }: { path: { id: string } }) => ({
        data: { id: path.id, directory: "/tmp", ...(path.id === PARENT ? {} : { parentID: PARENT }) },
      }),
      create: async ({ body }: { body: Body }) => {
        const session = `ses_child_${created.length + 1}`
        created.push({ session, model: `${body.model?.providerID}/${body.model?.id} ${body.model?.variant}` })
        return { data: { id: session } }
      },
      message: async () => ({ data: { info: { role: "assistant", providerID: "anthropic" } } }),
      messages: async ({ path, query }: { path: { id: string }; query?: object }) => {
        if (!query && answered.has(path.id)) await hooks.duringFinalRead?.(path.id)
        if (!prompted.some(({ session }) => session === path.id)) held.polled?.()
        return historyOf(path.id)
      },
      status: async () => ({
        data: Object.fromEntries(
          prompted.map(({ session }) => [session, { type: answered.has(session) ? "idle" : "busy" }]),
        ),
      }),
      todo: async () => ({ data: [] }),
      children: async () => ({ data: [] }),
      abort: async () => ({}),
      prompt: promptAsync,
      promptAsync,
    },
  }
  const background = new BackgroundManager({
    pluginContext: unsafeTestValue({ client, directory: "/tmp" }),
    enableParentSessionNotifications: false,
  })
  manager = background
  const tool = createDelegateTask(
    unsafeTestValue({
      manager: background,
      client,
      directory: "/tmp",
      claudeCodeAgentsEnabled: false,
      syncPollTimeoutMs: 10_000,
      userCategories: {
        quick: {
          model: "anthropic/claude-sonnet-5-5",
          variant: "medium",
          fallback_models: ["anthropic/claude-haiku-5-5"],
          is_unstable_agent: true,
        },
      },
    }),
  )
  return {
    held,
    hooks,
    created,
    prompted,
    run: async (pick: string, run_in_background: boolean) =>
      String(
        await tool.execute(
          unsafeTestValue({
            description: "pick test",
            prompt: "say hi",
            load_skills: [],
            category: "quick",
            run_in_background,
          }),
          unsafeTestValue({
            sessionID: PARENT,
            messageID: "msg_parent",
            agent: "sisyphus",
            abort: new AbortController().signal,
            taskModelDefault: { version: 2, resolve: async () => ({ model: pick, variant: "high" }) },
          }),
        ),
      ),
    prompts: (count: number) =>
      prompted.length >= count ? Promise.resolve() : new Promise<void>((resolve) => waiting.set(count, resolve)),
    answer: (session: string) => answered.add(session),
    /** The session goes idle on its error, as it does in the engine. */
    failOnQuota: (sessionID: string) => {
      answered.add(sessionID)
      background.handleEvent({
        type: "session.error",
        properties: {
          sessionID,
          error: {
            name: "AI_APICallError",
            data: { error: { type: "usage_limit_reached", message: "The usage limit has been reached" } },
          },
        },
      })
    },
  }
}

describe("a picked model in the real background manager", () => {
  test("hands a monitored call to the setting's own model when it fails, and the call returns that answer", async () => {
    const engine = createEngine()
    const call = engine.run("openai/gpt-6.2-sol", false)
    await engine.prompts(1)
    engine.failOnQuota("ses_child_1")
    await engine.prompts(2)
    engine.answer("ses_child_2")
    const result = await call

    const sent = [
      { session: "ses_child_1", model: "openai/gpt-6.2-sol high" },
      { session: "ses_child_2", model: "anthropic/claude-sonnet-5-5 medium" },
    ]
    expect(engine.created).toEqual(sent)
    expect(engine.prompted).toEqual(sent)
    expect(result).toContain("answer of ses_child_2")
    expect(result).not.toContain("answer of ses_child_1")
    expect(result).toContain("This model (anthropic/claude-sonnet-5-5)")
    expect(result).toContain("session_id: ses_child_2")
  })

  test("waits for a child whose prompt is still on its way", async () => {
    const engine = createEngine()
    const arrives = Promise.withResolvers<void>()
    const polledOften = Promise.withResolvers<void>()
    let polls = 0
    engine.held.until = arrives.promise
    engine.held.polled = () => {
      if (++polls === 10) polledOften.resolve()
    }
    const call = engine.run("openai/gpt-6.2-sol", false)
    await polledOften.promise
    arrives.resolve()
    await engine.prompts(1)
    engine.answer("ses_child_1")

    expect(await call).toContain("answer of ses_child_1")
  })

  test("goes on to the fallback's answer when the model fails while the result is read", async () => {
    const engine = createEngine()
    engine.hooks.duringFinalRead = async (session) => {
      if (session !== "ses_child_1") return
      engine.failOnQuota(session)
      await engine.prompts(2)
      engine.answer("ses_child_2")
    }
    const call = engine.run("openai/gpt-6.2-sol", false)
    await engine.prompts(1)
    engine.answer("ses_child_1")
    const result = await call

    expect(result).toContain("answer of ses_child_2")
    expect(result).not.toContain("answer of ses_child_1")
    expect(result).toContain("session_id: ses_child_2")
  })

  test.each([true, false])("sends a pick on a loaner tier to that tier (in the background: %s)", async (background) => {
    const engine = createEngine()
    const call = engine.run(`${TIER}/claude-opus-5-5`, background)
    await engine.prompts(1)
    engine.answer("ses_child_1")
    await call

    const sent = [{ session: "ses_child_1", model: `${TIER}/claude-opus-5-5 high` }]
    expect(engine.created).toEqual(sent)
    expect(engine.prompted).toEqual(sent)
    // Both the background task's record and the monitored one say that a person picked the tier.
    expect(runsOnPickedModel("ses_child_1", { providerID: TIER, modelID: "claude-opus-5-5" })).toBe(true)
  })
})
