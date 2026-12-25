import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test"
import type { ProviderModelsConfig } from "../../config/schema/provider-models"
import * as connectedProvidersCache from "../../shared/connected-providers-cache"
import { __resetModelCache } from "../../shared/model-availability"
import * as storageDetection from "../../shared/opencode-storage-detection"
import { releaseAllPromptAsyncReservationsForTesting } from "../../shared/prompt-async-gate"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { resolveTaskModelPick, type TaskModelTarget } from "./task-model-default"
import { __resetTimingConfig, __setTimingConfig } from "./timing"
import { createDelegateTask } from "./tools"
import type { DelegateTaskToolOptions } from "./types"

type Model = { readonly providerID: string; readonly modelID: string; readonly variant?: string }
type LaunchInput = {
  readonly agent?: string
  readonly model?: Model
  readonly variant?: string
  readonly fallbackChain?: ReadonlyArray<{
    readonly providers: readonly string[]
    readonly model: string
    readonly variant?: string
  }>
  readonly forkFromParent?: unknown
}
type Pick = { readonly model: string; readonly variant: string | null }
const PICK: Pick = { model: "openai/gpt-6.2-sol", variant: "xhigh" }
const PICKED_MODEL = { providerID: "openai", modelID: "gpt-6.2-sol", variant: "xhigh" }
const JUNIOR_MODEL = { providerID: "openai", modelID: "gpt-6.1-sol", variant: "low" }

const PROVIDER_MODELS: ProviderModelsConfig = {
  openai: {
    agents: { explore: { model: "openai/gpt-6-luna-fast", variant: "low" } },
    categories: { quick: { model: "openai/gpt-6-luna-fast", variant: "low" } },
  },
}
/** What this machine can use, by provider and model, with the variants. */
const CATALOG: Record<string, Record<string, string[]>> = {
  openai: { "gpt-6.1-sol": ["low", "high"], "gpt-6-luna-fast": ["low"], "gpt-6.2-sol": ["high", "xhigh"] },
  anthropic: { "claude-haiku-5-5": [], "claude-sonnet-5-5": ["medium"] },
}
const AGENTS = [
  { name: "explore", mode: "subagent", model: { providerID: "openai", modelID: "gpt-6-luna-fast" }, variant: "low" },
  { name: "My-Reviewer", mode: "all" },
  { name: "Sisyphus - Ultraworker", mode: "all" },
  { name: "Hephaestus - Deep Agent", mode: "all" },
  { name: "Prometheus - Plan Builder", mode: "all" },
  { name: "Atlas - Plan Executor", mode: "all" },
  { name: "Sisyphus-Junior", mode: "all" },
  { name: "build", mode: "primary" },
  { name: "secret", mode: "subagent", hidden: true },
]
const toolContext = {
  sessionID: "parent-session",
  messageID: "parent-message",
  agent: "sisyphus",
  abort: new AbortController().signal,
}

function createHarness(
  options: Partial<DelegateTaskToolOptions> = {},
  { parentModel, broken }: { readonly parentModel?: Model; readonly broken?: "agents" | "config" | "messages" } = {},
) {
  const launches: LaunchInput[] = []
  const prompts: LaunchInput[] = []
  const prompt = async ({ body }: { body: LaunchInput }) => {
    prompts.push(body)
    return { data: {} }
  }
  const failed = { error: { name: "UnknownError", data: { message: "database is locked" } } }
  const client = {
    app: { agents: async () => (broken === "agents" ? failed : { data: AGENTS }) },
    config: {
      get: async () => (broken === "config" ? failed : { data: { model: "anthropic/claude-sonnet-5-5" } }),
      providers: async () => ({
        data: {
          providers: Object.entries(CATALOG).map(([id, models]) => ({
            id,
            models: Object.fromEntries(
              Object.entries(models).map(([model, names]) => [
                model,
                { variants: Object.fromEntries(names.map((name) => [name, {}])) },
              ]),
            ),
          })),
        },
      }),
    },
    session: {
      get: async () => ({ data: { directory: "/tmp" } }),
      create: async () => ({ data: { id: "ses_child" } }),
      prompt,
      promptAsync: prompt,
      messages: async ({ path }: { path: { id: string } }) =>
        broken === "messages"
          ? failed
          : {
              data:
                path.id === toolContext.sessionID && parentModel
                  ? [{ info: { role: "user", agent: toolContext.agent, model: parentModel } }]
                  : [],
            },
      status: async () => ({ data: {} }),
    },
  }
  const manager = {
    launch: async (input: LaunchInput) => {
      launches.push(input)
      return {
        id: `bg_${launches.length}`,
        sessionId: `ses_child_${launches.length}`,
        status: "running",
        agent: input.agent,
      }
    },
    getTask: () => ({ status: "completed" }),
    getTasksByParentSession: () => [],
    resume: async ({ sessionId }: { sessionId: string }) => ({
      id: "bg_resumed",
      sessionId,
      agent: "explore",
      status: "running",
    }),
  }
  const tool = createDelegateTask(
    unsafeTestValue({
      manager,
      client,
      directory: "/tmp",
      userCategories: { quick: {} },
      agentOverrides: { "sisyphus-junior": { model: "openai/gpt-6.1-sol", variant: "xhigh" } },
      sisyphusJuniorModel: "openai/gpt-6.1-sol",
      claudeCodeAgentsEnabled: false,
      ...options,
    }),
  )
  return { tool, client, launches, prompts }
}

/** The engine's lookup, which records what it is asked. */
function lookup(answer: (target: TaskModelTarget) => Promise<Pick | undefined> = async () => PICK) {
  const asked: TaskModelTarget[] = []
  return {
    asked,
    taskModelDefault: {
      version: 2 as const,
      resolve: (target: TaskModelTarget) => {
        asked.push(target)
        return answer(target)
      },
    },
  }
}

async function run(
  tool: ReturnType<typeof createDelegateTask>,
  args: Record<string, unknown>,
  { taskModelDefault }: { readonly taskModelDefault?: unknown } = {},
): Promise<string> {
  const result = await tool.execute(
    unsafeTestValue({ description: "pick test", prompt: "say hi", load_skills: [], ...args }),
    unsafeTestValue({ ...toolContext, ...(taskModelDefault ? { taskModelDefault } : {}) }),
  )
  return typeof result === "string" ? result : JSON.stringify(result)
}

let spies: Array<ReturnType<typeof spyOn>> = []

beforeEach(() => {
  __resetModelCache()
  __setTimingConfig({ WAIT_FOR_SESSION_INTERVAL_MS: 1, WAIT_FOR_SESSION_TIMEOUT_MS: 50 })
  const cache = {
    connected: Object.keys(CATALOG),
    models: Object.fromEntries(
      Object.entries(CATALOG).map(([id, models]) => [
        id,
        Object.entries(models).map(([model, names]) => ({
          id: model,
          variants: Object.fromEntries(names.map((name) => [name, {}])),
        })),
      ]),
    ),
    updatedAt: "2026-12-25T00:00:00.000Z",
  }
  spies = [
    spyOn(storageDetection, "isSqliteBackend").mockReturnValue(true),
    spyOn(connectedProvidersCache, "readConnectedProvidersCache").mockReturnValue(Object.keys(CATALOG)),
    spyOn(connectedProvidersCache, "readProviderModelsCache").mockReturnValue(cache),
  ]
})

afterEach(() => {
  __resetTimingConfig()
  releaseAllPromptAsyncReservationsForTesting()
  for (const spy of spies) spy.mockRestore()
})

describe("a model picked for a subtask", () => {
  test.each([
    ["a category", { category: "quick" }, { kind: "category", name: "quick" }, "Sisyphus-Junior"],
    ["an agent", { subagent_type: "explore" }, { kind: "agent", name: "explore" }, "explore"],
    ["a person's own agent", { subagent_type: "My-Reviewer" }, { kind: "agent", name: "my-reviewer" }, "My-Reviewer"],
  ] as const)("runs %s", async (_name, args, target, agent) => {
    const { tool, launches } = createHarness()
    const engine = lookup()
    const result = await run(tool, args, engine)
    expect(engine.asked).toEqual([target])
    expect(launches.map((launch) => [launch.agent, launch.model])).toEqual([[agent, PICKED_MODEL]])
    expect(result).not.toContain("not used")
  })

  test("beats the category's own model, and that model comes first when the pick fails", async () => {
    const { tool, launches } = createHarness({
      userCategories: {
        quick: {
          model: "anthropic/claude-sonnet-5-5",
          variant: "medium",
          fallback_models: ["anthropic/claude-haiku-5-5"],
        },
      },
    })
    await run(tool, { category: "quick" }, lookup())
    expect(launches[0]?.model).toEqual(PICKED_MODEL)
    expect(launches[0]?.fallbackChain?.map(({ providers, model, variant }) => [providers[0], model, variant])).toEqual([
      ["anthropic", "claude-sonnet-5-5", "medium"],
      ["anthropic", "claude-haiku-5-5", undefined],
    ])
  })

  test("runs a category whose required model is missing", async () => {
    const { tool, launches } = createHarness({ sisyphusJuniorModel: undefined, agentOverrides: {}, userCategories: {} })
    expect(await run(tool, { category: "deep-high" })).toContain("requires model")
    expect(launches).toEqual([])
    await run(tool, { category: "deep-high" }, lookup())
    expect(launches.map(({ model }) => model)).toEqual([PICKED_MODEL])
  })

  test("keeps the category's parameters, but not the effort and thinking budget set for another model", async () => {
    const { tool, launches } = createHarness({
      userCategories: {
        quick: {
          model: "anthropic/claude-sonnet-5-5",
          temperature: 0.3,
          reasoning: "max",
          thinking: { type: "enabled", budgetTokens: 9000 },
        },
      },
    })
    await run(tool, { category: "quick" }, lookup())
    expect(launches[0]?.model).toEqual({ ...PICKED_MODEL, temperature: 0.3 })
  })

  test("without a level asks for the model's default by name", async () => {
    const { tool, launches } = createHarness()
    await run(
      tool,
      { subagent_type: "explore" },
      lookup(async () => ({ ...PICK, variant: null })),
    )
    expect(launches[0]?.model).toEqual({ ...PICKED_MODEL, variant: "default" })
  })

  test.each([false, true])("also runs a foreground call (monitored: %s)", async (monitored) => {
    const { tool, launches, prompts } = createHarness({
      userCategories: { quick: { is_unstable_agent: monitored } },
      syncPollTimeoutMs: 50,
    })
    await run(tool, { category: "quick", run_in_background: false }, lookup())
    if (monitored) expect(launches.map(({ model }) => model)).toEqual([PICKED_MODEL])
    else expect(prompts[0]).toMatchObject({ model: { providerID: "openai", modelID: "gpt-6.2-sol" }, variant: "xhigh" })
  })

  test("is asked for once per fan-out call and anew on the next one", async () => {
    const { tool, launches } = createHarness()
    let pick: Pick | undefined = PICK
    const engine = lookup(async () => pick)
    await run(tool, { category: "quick", items: ["first part", "second part"], wake: "none" }, engine)
    pick = undefined
    await run(tool, { category: "quick" }, engine)
    expect(engine.asked).toHaveLength(2)
    expect(launches.map(({ model }) => model)).toEqual([PICKED_MODEL, PICKED_MODEL, JUNIOR_MODEL])
  })
})

describe("no model is asked for", () => {
  test.each([
    ["a category with a provider", { category: "quick", provider: "openai" }],
    ["an agent with a provider", { subagent_type: "explore", provider: "openai" }],
    ["a fork", { subagent_type: "fork" }],
    ["a continued session", { task_id: "ses_existing" }],
    ["Hephaestus", { subagent_type: "hephaestus" }],
    ["Sisyphus", { subagent_type: "sisyphus" }],
    ["Atlas", { subagent_type: "atlas" }],
    ["Prometheus", { subagent_type: "prometheus" }],
  ])("for %s", async (_name, args) => {
    const { tool } = createHarness(
      { providerModels: PROVIDER_MODELS },
      { parentModel: { providerID: "anthropic", modelID: "claude-sonnet-5-5" } },
    )
    const engine = lookup()
    await run(tool, args, engine)
    expect(engine.asked).toEqual([])
  })

  test.each(["anthropic-cybersec", "anthropic-restricted"])("under a parent on %s", async (providerID) => {
    const { tool, launches } = createHarness({}, { parentModel: { providerID, modelID: "claude-opus-5-5" } })
    const engine = lookup()
    await run(tool, { category: "quick" }, engine)
    await run(tool, { subagent_type: "explore" }, engine)
    expect(engine.asked).toEqual([])
    expect(launches.map(({ model }) => model?.modelID)).toEqual(["gpt-6.1-sol", "gpt-6-luna-fast"])
  })

  test("from an engine with another version of the lookup", async () => {
    const { tool, launches } = createHarness()
    const { asked, taskModelDefault } = lookup()
    await run(tool, { category: "quick" }, { taskModelDefault: { ...taskModelDefault, version: 1 } })
    expect(asked).toEqual([])
    expect(launches[0]?.model).toEqual(JUNIOR_MODEL)
  })
})

describe("a pick that cannot be used", () => {
  const failing = (message: string) => lookup(() => Promise.reject(new Error(message)))
  test.each([
    [
      "is not set up here",
      lookup(async () => ({ ...PICK, model: "openai/gpt-6.2" })),
      "openai/gpt-6.2 xhigh, was not used: openai/gpt-6.2 is not available on this machine",
    ],
    [
      "has no such level",
      lookup(async () => ({ ...PICK, variant: "low" })),
      'openai/gpt-6.2-sol low, was not used: openai/gpt-6.2-sol has no variant "low"',
    ],
    [
      "is no model name",
      lookup(async () => ({ model: "gpt", variant: null })),
      'gpt, was not used: "gpt" is not a provider/model name',
    ],
    ["is behind a locked database", failing("database is locked"), "could not be read: database is locked"],
    ["is rejected", failing("no such session"), "could not be read: no such session"],
  ])("because it %s leaves the setting, and the result says why", async (_name, engine, reason) => {
    const { tool, launches } = createHarness()
    const category = await run(tool, { category: "quick" }, engine)
    const agent = await run(tool, { subagent_type: "explore" }, engine)
    expect(launches.map(({ model }) => model?.modelID)).toEqual(["gpt-6.1-sol", "gpt-6-luna-fast"])
    expect(category).toEndWith(`${reason}; using openai/gpt-6.1-sol low.`)
    expect(agent).toContain(`${reason}; using openai/gpt-6-luna-fast`)
  })

  test("is given up after two seconds", async () => {
    jest.useFakeTimers()
    try {
      const waiting = resolveTaskModelPick(
        lookup(() => new Promise(() => {})).taskModelDefault,
        { kind: "agent", name: "explore" },
        createHarness().client,
      )
      jest.advanceTimersByTime(2_000)
      expect(await waiting).toEqual({ kind: "unused", reason: "no answer in 2000 ms" })
    } finally {
      jest.useRealTimers()
    }
  })

  test("is named with its reason when the category cannot run either", async () => {
    const { tool } = createHarness({ sisyphusJuniorModel: undefined, agentOverrides: {}, userCategories: {} })
    const result = await run(tool, { category: "deep-high" }, failing("database is locked"))
    expect(result).toContain("requires model")
    expect(result).toEndWith("could not be read: database is locked.")
  })
})

describe("the rows a model can be picked for", () => {
  const options: Partial<DelegateTaskToolOptions> = {
    sisyphusJuniorModel: undefined,
    agentOverrides: {},
    userCategories: {
      quick: { model: "anthropic/claude-sonnet-5-5", variant: "medium" },
      mine: { model: "openai/gpt-6.2-sol", reasoning: "high" },
      off: { model: "openai/gpt-6.2-sol", disable: true },
    },
  }

  test("are the enabled categories and callable agents on OMO's own setting", async () => {
    const { tool, launches } = createHarness(options)
    const { rows, notApplied } = await tool.taskModelRows({ sessionID: toolContext.sessionID })
    const row = (name: string) => rows.find((candidate) => candidate.name === name)
    expect(notApplied).toBeUndefined()
    expect(row("quick")).toEqual({
      kind: "category",
      name: "quick",
      model: "anthropic/claude-sonnet-5-5",
      variant: "medium",
    })
    expect(row("mine")).toEqual({ kind: "category", name: "mine", model: "openai/gpt-6.2-sol", variant: "high" })
    expect(row("off")).toBeUndefined()
    expect(row("deep-high")).toMatchObject({
      kind: "category",
      model: null,
      unavailable: expect.stringContaining("requires model"),
    })
    expect(rows.filter(({ kind }) => kind === "agent").map(({ name }) => name)).toEqual(["explore", "my-reviewer"])
    expect(row("explore")).toMatchObject({ model: "openai/gpt-6-luna-fast", variant: "low" })
    expect(row("my-reviewer")).toEqual({ kind: "agent", name: "my-reviewer", model: null, variant: null })
    expect(launches).toEqual([])
  })

  test("use up no turn of a round-robin list", async () => {
    const { tool, launches } = createHarness({
      ...options,
      userCategories: {
        turns: { models_distribution: "round_robin", models: ["openai/gpt-6.2-sol", "anthropic/claude-sonnet-5-5"] },
      },
    })
    for (let read = 0; read < 3; read++) await tool.taskModelRows({ sessionID: toolContext.sessionID })
    await run(tool, { category: "turns" })
    await run(tool, { category: "turns" })
    expect(launches.map(({ model }) => model?.modelID)).toEqual(["gpt-6.2-sol", "claude-sonnet-5-5"])
  })

  test("say when picks do not apply in the session", async () => {
    const { tool } = createHarness(options, {
      parentModel: { providerID: "anthropic-cybersec", modelID: "claude-opus-5-5" },
    })
    const { rows, notApplied } = await tool.taskModelRows({ sessionID: toolContext.sessionID })
    expect(rows.length).toBeGreaterThan(0)
    expect(notApplied).toContain("anthropic-cybersec")
  })

  test.each(["agents", "config", "messages"] as const)("reject when the %s cannot be read", async (broken) => {
    const { tool } = createHarness(options, { broken })
    await expect(tool.taskModelRows({ sessionID: toolContext.sessionID })).rejects.toThrow("database is locked")
  })

  test("belong to a tool that takes the lookup", () => {
    expect(createHarness().tool.taskModelDefault).toBe(2)
  })
})
