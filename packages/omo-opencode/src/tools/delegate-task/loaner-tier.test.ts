import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import * as connectedProvidersCache from "../../shared/connected-providers-cache"
import { __resetModelCache } from "../../shared/model-availability"
import { releaseAllPromptAsyncReservationsForTesting } from "../../shared/prompt-async-gate"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { __resetTimingConfig, __setTimingConfig } from "./timing"
import { createDelegateTask } from "./tools"
import type { DelegateTaskToolOptions } from "./types"

type LaunchInput = {
  readonly model?: { readonly providerID: string; readonly modelID: string; readonly variant?: string }
  readonly fallbackChain?: unknown
}

const toolContext = {
  sessionID: "parent-session",
  messageID: "parent-message",
  agent: "sisyphus",
  abort: new AbortController().signal,
}

const ENGINE_MODELS: Record<string, string[]> = {
  openai: ["gpt-6.1-sol", "gpt-6-luna-fast", "gpt-7-new"],
  anthropic: ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"],
  "openai-prioritized": ["gpt-6.1-sol", "gpt-6-luna-fast"],
  "openai-unrestricted": ["gpt-6.1-sol", "gpt-6-luna-fast"],
  "anthropic-prioritized": ["claude-sonnet-5-5", "claude-opus-5-5"],
  "anthropic-unrestricted": ["claude-sonnet-5-5", "claude-opus-5-5"],
}

function createHarness(parentProviderID: string, options: Partial<DelegateTaskToolOptions> = {}, engine = ENGINE_MODELS) {
  const launches: LaunchInput[] = []
  const manager = {
    launch: async (input: LaunchInput & { agent?: string }) => {
      launches.push(input)
      return { id: `bg_${launches.length}`, sessionId: `ses_child_${launches.length}`, status: "running", agent: input.agent }
    },
    getTask: () => ({ status: "error", error: "stopped by the test" }),
    getTasksByParentSession: () => [],
    registerTaskGroup: () => {},
    settleTaskGroupSize: () => {},
    cancelTask: async () => true,
  }
  const client = {
    app: {
      agents: async () => ({
        data: [
          { name: "explore", mode: "subagent", model: { providerID: "openai", modelID: "gpt-6-luna-fast" } },
          { name: "sisyphus", mode: "primary", model: { providerID: "anthropic", modelID: "claude-opus-5-5" } },
        ],
      }),
    },
    config: {
      get: async () => ({ data: { model: "anthropic/claude-sonnet-5-5" } }),
      providers: async () => ({
        data: {
          providers: Object.entries(engine).map(([id, models]) => ({ id, models: Object.fromEntries(models.map((model) => [model, {}])) })),
        },
      }),
    },
    session: {
      get: async () => ({ data: { directory: "/tmp" } }),
      create: async () => ({ data: { id: "ses_child" } }),
      prompt: async () => ({ data: {} }),
      promptAsync: async () => ({ data: {} }),
      message: async () => ({
        data: { info: { id: "parent-message", role: "assistant", providerID: parentProviderID, modelID: "parent-model", variant: "high" } },
      }),
      messages: async () => ({ data: [] }),
      status: async () => ({ data: {} }),
    },
  }
  const tool = createDelegateTask(
    unsafeTestValue({
      manager,
      client,
      directory: "/tmp",
      userCategories: { quick: { model: "anthropic/claude-opus-5-5", variant: "max" } },
      agentOverrides: { "sisyphus-junior": { model: "openai/gpt-6.1-sol", variant: "xhigh" } },
      sisyphusJuniorModel: "openai/gpt-6.1-sol",
      ...options,
    }),
  )
  return { tool, launches }
}

async function run(tool: ReturnType<typeof createDelegateTask>, args: Record<string, unknown>): Promise<string> {
  const result = await tool.execute(
    unsafeTestValue({ description: "tier test", prompt: "say hi", load_skills: [], run_in_background: true, ...args }),
    unsafeTestValue(toolContext),
  )
  return typeof result === "string" ? result : JSON.stringify(result)
}

describe("task under a parent on a loaner tier", () => {
  const spies: Array<ReturnType<typeof spyOn>> = []

  beforeEach(() => {
    __resetModelCache()
    __setTimingConfig({ WAIT_FOR_SESSION_INTERVAL_MS: 1, WAIT_FOR_SESSION_TIMEOUT_MS: 50 })
    /* The shared cache file as a tab from before the tiers listed their speed variants rewrites it: what it says about
       a tier decides nothing. */
    spies.push(
      spyOn(connectedProvidersCache, "readConnectedProvidersCache").mockReturnValue(Object.keys(ENGINE_MODELS)),
      spyOn(connectedProvidersCache, "readProviderModelsCache").mockReturnValue({
        connected: Object.keys(ENGINE_MODELS),
        models: {
          openai: ENGINE_MODELS.openai ?? [],
          anthropic: ENGINE_MODELS.anthropic ?? [],
          "openai-unrestricted": ["gpt-6.1-sol", "gpt-7-new"],
        },
        updatedAt: "2026-12-25T00:00:00.000Z",
      }),
    )
  })

  afterEach(() => {
    __resetTimingConfig()
    releaseAllPromptAsyncReservationsForTesting()
    for (const spy of spies.splice(0)) spy.mockRestore()
  })

  for (const tier of ["prioritized", "unrestricted"]) {
    test(`#given a category pinned to Claude #then the child runs on anthropic-${tier} with its model and variant`, async () => {
      const { tool, launches } = createHarness(`openai-${tier}`)
      const text = await run(tool, { category: "quick" })
      expect(launches[0]?.model).toMatchObject({ providerID: `anthropic-${tier}`, modelID: "claude-opus-5-5", variant: "max" })
      // What takes it off the tier again if it has to wait for a slot and its parent leaves meanwhile.
      expect(launches[0]?.followedFrom).toBe("anthropic")
      expect(text).not.toContain("is not listed")
    })

    test(`#given a subagent on a GPT speed variant #then it runs on openai-${tier}, as the engine lists it`, async () => {
      const { tool, launches } = createHarness(`anthropic-${tier}`)
      await run(tool, { subagent_type: "explore" })
      expect(launches[0]?.model).toMatchObject({ providerID: `openai-${tier}`, modelID: "gpt-6-luna-fast" })
    })
  }

  test("#given provider #then it names the family, and the tier stays the parent's", async () => {
    const { tool, launches } = createHarness("anthropic-unrestricted", {
      providerModels: { openai: { agents: { explore: { model: "openai/gpt-6.1-sol", variant: "low" } }, categories: {} } },
    })
    await run(tool, { subagent_type: "explore", provider: "openai" })
    expect(launches[0]?.model).toMatchObject({ providerID: "openai-unrestricted", modelID: "gpt-6.1-sol", variant: "low" })
  })

  test("#given items #then every child runs on the tier", async () => {
    const { tool, launches } = createHarness("anthropic-unrestricted")
    await run(tool, { subagent_type: "explore", items: ["a", "b"] })
    expect(launches.map((launch) => launch.model?.providerID)).toEqual(["openai-unrestricted", "openai-unrestricted"])
    expect(launches.map((launch) => launch.followedFrom)).toEqual(["openai", "openai"])
  })

  test("#given an unstable category in the foreground #then its monitored child runs on the tier too", async () => {
    const { tool, launches } = createHarness("anthropic-unrestricted", {
      userCategories: { quick: { model: "openai/gpt-6.1-sol", is_unstable_agent: true } },
    })
    await run(tool, { category: "quick", run_in_background: false })
    expect(launches[0]).toMatchObject({ model: { providerID: "openai-unrestricted", modelID: "gpt-6.1-sol" }, followedFrom: "openai" })
  })

  test("#given a fork #then it keeps the parent's own model", async () => {
    const { tool, launches } = createHarness("anthropic-unrestricted")
    await run(tool, { subagent_type: "fork" })
    expect(launches[0]?.model).toEqual({ providerID: "anthropic-unrestricted", modelID: "parent-model", variant: "high" })
    expect(launches[0]?.followedFrom).toBe("anthropic")
  })

  test("#given a fork under a plain parent, or a pin that names the tier #then nothing says the child followed", async () => {
    const fork = createHarness("anthropic")
    await run(fork.tool, { subagent_type: "fork" })
    const pinned = createHarness("anthropic-unrestricted", { agentOverrides: { explore: { model: "openai-unrestricted/gpt-6.1-sol" } } })
    await run(pinned.tool, { subagent_type: "explore" })
    expect(pinned.launches[0]?.model?.providerID).toBe("openai-unrestricted")
    expect([fork.launches[0]?.followedFrom, pinned.launches[0]?.followedFrom]).toEqual([undefined, undefined])
  })

  test("#given fallback models #then listed ones move with the child", async () => {
    const { tool, launches } = createHarness("openai-unrestricted", {
      agentOverrides: {
        explore: { model: "openai/gpt-6.1-sol", fallback_models: ["anthropic/claude-opus-5-5", "anthropic/claude-haiku-5-5"] },
      },
    })
    await run(tool, { subagent_type: "explore" })
    expect(launches[0]?.fallbackChain).toEqual([
      expect.objectContaining({ providers: ["anthropic-unrestricted"], model: "claude-opus-5-5" }),
      expect.objectContaining({ providers: ["anthropic"], model: "claude-haiku-5-5" }),
    ])
  })

  test("#given a model the tier does not list #then the child stays plain, and the start result names it", async () => {
    const { tool, launches } = createHarness("openai-unrestricted", {
      agentOverrides: { explore: { model: "openai/gpt-7-new" } },
    })
    const text = await run(tool, { subagent_type: "explore" })
    expect(launches[0]?.model).toMatchObject({ providerID: "openai", modelID: "gpt-7-new" })
    expect(text).toContain("openai/gpt-7-new")
    expect(text).toContain("openai-unrestricted")
  })

  test.each([
    ["another tier", "openai-prioritized/gpt-6.1-sol", "openai-prioritized"],
    ["another provider", "google/gemini-4", "google"],
  ])("#given a pin that names %s #then it is left alone", async (_what, model, providerID) => {
    const { tool, launches } = createHarness("openai-unrestricted", { agentOverrides: { explore: { model } } }, {
      ...ENGINE_MODELS,
      google: ["gemini-4"],
    })
    const text = await run(tool, { subagent_type: "explore" })
    expect(launches[0]?.model?.providerID).toBe(providerID)
    expect(text).not.toContain("is not listed")
  })

  test.each(["anthropic", "openai", "google"])("#given a parent on plain %s #then nothing moves", async (providerID) => {
    const { tool, launches } = createHarness(providerID)
    await run(tool, { subagent_type: "explore" })
    await run(tool, { category: "quick" })
    expect(launches.map((launch) => launch.model?.providerID)).toEqual(["openai", "anthropic"])
  })
})
