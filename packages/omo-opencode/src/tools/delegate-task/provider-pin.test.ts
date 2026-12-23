import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import type { ProviderModelsConfig } from "../../config/schema/provider-models"
import { createToolExecuteBeforeHandler } from "../../plugin/tool-execute-before"
import * as connectedProvidersCache from "../../shared/connected-providers-cache"
import { __resetModelCache } from "../../shared/model-availability"
import * as storageDetection from "../../shared/opencode-storage-detection"
import { releaseAllPromptAsyncReservationsForTesting } from "../../shared/prompt-async-gate"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { __resetTimingConfig, __setTimingConfig } from "./timing"
import { createDelegateTask } from "./tools"
import type { DelegateTaskToolOptions } from "./types"

type LaunchInput = Record<string, unknown> & {
  readonly agent?: string
  readonly model?: { readonly providerID: string; readonly modelID: string; readonly variant?: string }
  readonly fallbackChain?: unknown
  readonly providerPin?: string
}

type SavedProfile = { readonly agent: string | null; readonly model: string; readonly variant: string | null }
const savedProfile: SavedProfile = { agent: null, model: "openai/gpt-6.2-sol", variant: "xhigh" }

const PROVIDER_MODELS: ProviderModelsConfig = {
  openai: {
    agents: { explore: { model: "openai/gpt-6-luna-fast", variant: "low" } },
    categories: { quick: { model: "openai/gpt-6-luna-fast", variant: "low" } },
  },
  anthropic: {
    agents: { explore: { model: "anthropic/claude-haiku-5-5" } },
    categories: { quick: { model: "anthropic/claude-haiku-5-5" } },
  },
}

const toolContext = {
  sessionID: "parent-session",
  messageID: "parent-message",
  agent: "sisyphus",
  abort: new AbortController().signal,
}

function createHarness(options: Partial<DelegateTaskToolOptions> = {}, parentModel?: LaunchInput["model"]) {
  const launches: LaunchInput[] = []
  const resumes: string[] = []
  const prompts: LaunchInput[] = []
  const tasks: Array<{ id: string; sessionId: string; description: unknown }> = []
  const prompt = async ({ body }: { body: LaunchInput }) => {
    prompts.push(body)
    return { data: {} }
  }
  const manager = {
    launch: async (input: LaunchInput) => {
      launches.push(input)
      const task = {
        id: `bg_${launches.length}`,
        sessionId: `ses_child_${launches.length}`,
        description: input.description,
        status: "running",
        agent: input.agent,
      }
      tasks.push(task)
      return task
    },
    getTask: () => ({ status: "completed" }),
    getTasksByParentSession: () => tasks,
    resume: async ({ sessionId }: { sessionId: string }) => {
      resumes.push(sessionId)
      return { id: "bg_resumed", sessionId, agent: "explore", status: "running" }
    },
  }
  const client = {
    app: {
      agents: async () => ({
        data: [
          { name: "explore", mode: "subagent", model: { providerID: "openai", modelID: "gpt-6-luna-fast" } },
          { name: "primary", mode: "primary" },
          { name: "Prometheus", mode: "subagent" },
        ],
      }),
    },
    config: { get: async () => ({ data: { model: "anthropic/claude-sonnet-5-5" } }) },
    session: {
      get: async () => ({ data: { directory: "/tmp" } }),
      create: async () => ({ data: { id: "ses_child" } }),
      prompt,
      promptAsync: prompt,
      messages: async ({ path }: { path: { id: string } }) => ({
        data: path.id === toolContext.sessionID && parentModel
          ? [{ info: { role: "user", agent: toolContext.agent, model: parentModel } }]
          : [],
      }),
      status: async () => ({ data: {} }),
    },
  }
  const tool = createDelegateTask(
    unsafeTestValue({
      manager,
      client,
      directory: "/tmp",
      userCategories: { quick: { model: "anthropic/claude-haiku-5-5" } },
      agentOverrides: { "sisyphus-junior": { model: "openai/gpt-6.1-sol", variant: "xhigh" } },
      sisyphusJuniorModel: "openai/gpt-6.1-sol",
      claudeCodeAgentsEnabled: false,
      ...options,
    }),
  )
  const before = createToolExecuteBeforeHandler(unsafeTestValue({ ctx: { client }, hooks: {} }))
  const runThroughToolBefore = async (args: Record<string, unknown>, context: object) => {
    const output = { args: Object.freeze(args) }
    await before({ tool: "task", sessionID: toolContext.sessionID, callID: "call_task" }, output)
    return run(tool, output.args, context)
  }
  return { tool, launches, resumes, prompts, runThroughToolBefore }
}

async function run(
  tool: ReturnType<typeof createDelegateTask>,
  args: Record<string, unknown>,
  context: object = {},
): Promise<string> {
  const result = await tool.execute(
    unsafeTestValue({ description: "pin test", prompt: "say hi", load_skills: [], ...args }),
    unsafeTestValue({ ...toolContext, ...context }),
  )
  return typeof result === "string" ? result : JSON.stringify(result)
}

describe("task provider override", () => {
  let providerModelsSpy: ReturnType<typeof spyOn>
  let connectedSpy: ReturnType<typeof spyOn>

  beforeEach(() => {
    __resetModelCache()
    __setTimingConfig({ WAIT_FOR_SESSION_INTERVAL_MS: 1, WAIT_FOR_SESSION_TIMEOUT_MS: 50 })
    connectedSpy = spyOn(connectedProvidersCache, "readConnectedProvidersCache").mockReturnValue([
      "openai",
      "anthropic",
    ])
    providerModelsSpy = spyOn(connectedProvidersCache, "readProviderModelsCache").mockReturnValue({
      connected: ["openai", "anthropic"],
      models: {
        openai: [
          { id: "gpt-6.1-sol" },
          { id: "gpt-6-luna-fast" },
          { id: "gpt-6.2-sol", variants: { xhigh: {} } },
        ],
        anthropic: ["claude-haiku-5-5", "claude-sonnet-5-5"],
      },
      updatedAt: "2026-11-16T00:00:00.000Z",
    })
  })

  afterEach(() => {
    __resetTimingConfig()
    releaseAllPromptAsyncReservationsForTesting()
    connectedSpy.mockRestore()
    providerModelsSpy.mockRestore()
  })

  describe("#given a session subtask default", () => {
    test.each([
      { label: "category only", args: { category: "quick" }, modelID: "gpt-6.2-sol", variant: "xhigh" },
      { label: "explicit Junior", args: { category: "quick", subagent_type: "sisyphus-junior" }, modelID: "gpt-6.1-sol", variant: "low" },
      { label: "explicit named agent with category", args: { category: "quick", subagent_type: "explore" }, modelID: "gpt-6.1-sol", variant: "low" },
    ])("#then the tool-before hook preserves route intent for $label", async ({ args, modelID, variant }) => {
      const { launches, runThroughToolBefore } = createHarness({ userCategories: { quick: {} } })
      await runThroughToolBefore(args, {
        taskModelDefault: { version: 1, resolve: async () => savedProfile },
      })

      expect(launches.map(({ agent, model }) => ({ agent, model }))).toEqual([
        { agent: "Sisyphus-Junior", model: { providerID: "openai", modelID, variant } },
      ])
    })

    test.each([false, true])("#then explicit foreground uses the resolved route (monitored: %s)", async (monitored) => {
      const { tool, launches, prompts } = createHarness({
        userCategories: { quick: { is_unstable_agent: monitored } },
        syncPollTimeoutMs: 50,
      })
      await run(tool, { category: "quick", run_in_background: false }, {
        taskModelDefault: { version: 1, resolve: async () => savedProfile },
      })

      expect(launches).toHaveLength(monitored ? 1 : 0)
      expect(prompts).toHaveLength(monitored ? 0 : 1)
      if (monitored) {
        expect(launches[0]?.model).toEqual({ providerID: "openai", modelID: "gpt-6.2-sol", variant: "xhigh" })
      } else {
        expect(prompts[0]).toMatchObject({
          agent: "Sisyphus-Junior",
          model: { providerID: "openai", modelID: "gpt-6.2-sol" },
          variant: "xhigh",
        })
      }
    })

    test("#then every fan-out child launches on the saved route and clearing restores Junior on the next call", async () => {
      const { tool, launches } = createHarness({ userCategories: { quick: {} } })
      let profile: SavedProfile | undefined = savedProfile
      const requests: unknown[] = []
      const context = {
        taskModelDefault: {
          version: 1,
          resolve: async (request: unknown) => {
            requests.push(request)
            return profile
          },
        },
      }
      await run(tool, { category: "quick", items: ["first part", "second part"], wake: "none" }, context)
      profile = undefined
      await run(tool, { category: "quick" }, context)

      expect(requests).toEqual([{ kind: "category", name: "quick" }, { kind: "category", name: "quick" }])
      expect(launches.map(({ agent, model }) => ({ agent, model }))).toEqual([
        { agent: "Sisyphus-Junior", model: { providerID: "openai", modelID: "gpt-6.2-sol", variant: "xhigh" } },
        { agent: "Sisyphus-Junior", model: { providerID: "openai", modelID: "gpt-6.2-sol", variant: "xhigh" } },
        { agent: "Sisyphus-Junior", model: { providerID: "openai", modelID: "gpt-6.1-sol", variant: "low" } },
      ])
    })

    test("#then a selectable saved agent launches on the saved model without borrowing the category default variant", async () => {
      const { tool, launches } = createHarness({ userCategories: { quick: {} } })
      await run(tool, { category: "quick" }, {
        taskModelDefault: { version: 1, resolve: async () => ({ ...savedProfile, agent: "explore", variant: null }) },
      })

      expect(launches).toHaveLength(1)
      expect(launches[0]?.agent).toBe("explore")
      expect(launches[0]?.model).toEqual({ providerID: "openai", modelID: "gpt-6.2-sol", variant: "default" })
    })

    test.each([
      { profile: { ...savedProfile, model: "openai/gpt-6.2" }, note: "Saved subtask default openai/gpt-6.2 xhigh not used: openai/gpt-6.2 is not available" },
      { profile: { ...savedProfile, variant: "low" }, note: 'Saved subtask default openai/gpt-6.2-sol low not used: openai/gpt-6.2-sol has no variant "low"' },
      { profile: { ...savedProfile, agent: "primary" }, note: 'Saved subtask default primary openai/gpt-6.2-sol xhigh not used: agent "primary" cannot run this task' },
      { profile: { ...savedProfile, agent: "Prometheus" }, note: 'Saved subtask default Prometheus openai/gpt-6.2-sol xhigh not used: agent "Prometheus" cannot run this task' },
    ])("#then an unusable saved default leaves the Junior route and the result says why (%j)", async ({ profile, note }) => {
      const { tool, launches } = createHarness({ userCategories: { quick: {} } })
      const result = await run(tool, { category: "quick" }, { taskModelDefault: { version: 1, resolve: async () => profile } })

      expect(launches).toHaveLength(1)
      expect(launches[0]?.agent).toBe("Sisyphus-Junior")
      expect(launches[0]?.model).toEqual({ providerID: "openai", modelID: "gpt-6.1-sol", variant: "low" })
      expect(result.endsWith(`${note}; using openai/gpt-6.1-sol low.`)).toBe(true)
    })

    test("#then a default that could not be read is reported, and none saved is not", async () => {
      const { tool, launches } = createHarness({ userCategories: { quick: {} } })
      const failed = await run(tool, { category: "quick" }, {
        taskModelDefault: { version: 1, resolve: async () => { throw new Error("database is locked") } },
      })
      const none = await run(tool, { category: "quick" }, { taskModelDefault: { version: 1, resolve: async () => undefined } })

      expect(launches).toHaveLength(2)
      expect(failed.endsWith("Saved subtask default could not be read: database is locked; using openai/gpt-6.1-sol low.")).toBe(true)
      expect(none).not.toContain("Saved subtask default")
    })

    test("#then explicit routes, fork, continuation and hard-gated categories never ask for the saved route", async () => {
      const { tool, launches, resumes } = createHarness({
        providerModels: PROVIDER_MODELS,
        userCategories: {
          quick: { model: "anthropic/claude-haiku-5-5" },
          custom: { models: [{ model: "anthropic/claude-sonnet-5-5", variant: "medium" }] },
        },
        sisyphusJuniorModel: undefined,
      }, { providerID: "anthropic", modelID: "claude-opus-5-5", variant: "high" })
      const requests: unknown[] = []
      const context = {
        taskModelDefault: {
          version: 1,
          resolve: async (request: unknown) => {
            requests.push(request)
            return savedProfile
          },
        },
      }
      await run(tool, { category: "quick", provider: "openai" }, context)
      await run(tool, { category: "quick" }, context)
      await run(tool, { category: "custom" }, context)
      await run(tool, { subagent_type: "explore" }, context)
      await run(tool, { subagent_type: "fork" }, context)
      await run(tool, { task_id: "ses_existing" }, context)
      await run(tool, { category: "deep-high" }, context)

      expect(requests).toEqual([])
      expect(resumes).toEqual(["ses_existing"])
      expect(launches.map(({ agent, model, forkFromParent }) => [agent, model?.modelID, forkFromParent])).toEqual([
        ["Sisyphus-Junior", "gpt-6-luna-fast", undefined],
        ["Sisyphus-Junior", "claude-haiku-5-5", undefined],
        ["Sisyphus-Junior", "claude-sonnet-5-5", undefined],
        ["explore", "gpt-6-luna-fast", undefined],
        ["sisyphus", "claude-opus-5-5", true],
      ])
      expect(launches[4]?.model).toEqual({ providerID: "anthropic", modelID: "claude-opus-5-5", variant: "high" })
    })

    test("#then a monitored saved route still inherits the parent's restricted provider", async () => {
      using storage = spyOn(storageDetection, "isSqliteBackend").mockReturnValue(true)
      const catalog = {
        connected: ["anthropic", "anthropic-restricted"],
        models: {
          anthropic: [{ id: "claude-sonnet-5-5", variants: { medium: {} } }],
          "anthropic-restricted": [{ id: "claude-sonnet-5-5", variants: { medium: {} } }],
        },
        updatedAt: "2026-11-16T00:00:00.000Z",
      }
      providerModelsSpy.mockReturnValue(catalog)
      const findMetadata = connectedProvidersCache.findProviderModelMetadata
      using metadata = spyOn(connectedProvidersCache, "findProviderModelMetadata")
        .mockImplementation((providerID, modelID) => findMetadata(providerID, modelID, catalog))
      const { tool, launches } = createHarness(
        { userCategories: { quick: { is_unstable_agent: true } } },
        { providerID: "anthropic-restricted", modelID: "claude-opus-5-5" },
      )
      await run(tool, { category: "quick", run_in_background: false }, {
        taskModelDefault: { version: 1, resolve: async () => ({
          agent: null,
          model: "anthropic/claude-sonnet-5-5",
          variant: "medium",
        }) },
      })

      expect(launches).toHaveLength(1)
      expect(launches[0]?.model).toEqual({
        providerID: "anthropic-restricted", modelID: "claude-sonnet-5-5", variant: "medium",
      })
    })
  })

  describe("#given provider is omitted", () => {
    test("#then the launch is identical with and without provider_models configured", async () => {
      // given
      const plain = createHarness()
      const pinned = createHarness({ providerModels: PROVIDER_MODELS })

      // when
      await run(plain.tool, { category: "quick" })
      await run(pinned.tool, { category: "quick" })
      await run(plain.tool, { subagent_type: "explore" })
      await run(pinned.tool, { subagent_type: "explore" })

      // then
      expect(JSON.stringify(pinned.launches)).toBe(JSON.stringify(plain.launches))
      expect(plain.launches[0]?.model).toMatchObject({ providerID: "anthropic", modelID: "claude-haiku-5-5" })
    })

    test("#then the tool schema has no provider argument when no pin set is configured", () => {
      // given
      const plain = createHarness()
      const pinned = createHarness({ providerModels: PROVIDER_MODELS })

      // then
      expect(Object.keys(plain.tool.args)).not.toContain("provider")
      expect(Object.keys(pinned.tool.args)).toContain("provider")
    })
  })

  describe("#given provider is passed", () => {
    test("#then a category runs on the provider's pin, beating the category model, the Junior pin and fallbacks", async () => {
      // given
      const { tool, launches } = createHarness({ providerModels: PROVIDER_MODELS })

      // when
      await run(tool, { category: "quick", provider: "openai" })

      // then
      const launch = launches[0]
      expect(launch?.agent).toBe("Sisyphus-Junior")
      expect(launch?.model).toEqual({ providerID: "openai", modelID: "gpt-6-luna-fast", variant: "low" })
      expect(launch?.fallbackChain).toBeUndefined()
      expect(launch?.providerPin).toBe("openai")
    })

    test("#then a subagent runs on the provider's agent pin", async () => {
      // given
      const { tool, launches } = createHarness({ providerModels: PROVIDER_MODELS })

      // when
      await run(tool, { subagent_type: "explore", provider: "anthropic" })

      // then
      expect(launches[0]?.model).toEqual({ providerID: "anthropic", modelID: "claude-haiku-5-5" })
      expect(launches[0]?.fallbackChain).toBeUndefined()
      expect(launches[0]?.providerPin).toBe("anthropic")
    })

    test("#then a missing agent pin fails naming the provider, the agent and the key, and launches nothing", async () => {
      // given
      const { tool, launches } = createHarness({
        providerModels: { openai: { categories: { quick: { model: "openai/gpt-6-luna-fast" } } } },
      })

      // when
      const result = await run(tool, { subagent_type: "explore", provider: "openai" })

      // then
      expect(launches).toHaveLength(0)
      expect(result).toContain('provider "openai"')
      expect(result).toContain('agent "explore"')
      expect(result).toContain("provider_models.openai.agents.explore")
    })

    test("#then a missing category pin fails with its key", async () => {
      // given
      const { tool, launches } = createHarness({ providerModels: PROVIDER_MODELS })

      // when
      const result = await run(tool, { category: "writing", provider: "anthropic" })

      // then
      expect(launches).toHaveLength(0)
      expect(result).toContain('category "writing"')
      expect(result).toContain("provider_models.anthropic.categories.writing")
    })

    test("#then a provider without a pin set fails instead of using default routing", async () => {
      // given
      const { tool, launches } = createHarness({
        providerModels: { openai: PROVIDER_MODELS.openai },
      })

      // when
      const result = await run(tool, { category: "quick", provider: "anthropic" })

      // then
      expect(launches).toHaveLength(0)
      expect(result).toContain("provider_models.anthropic")
    })

    test("#then fork and continuation calls are refused", async () => {
      // given
      const { tool, launches } = createHarness({ providerModels: PROVIDER_MODELS })

      // when
      const forkResult = await run(tool, { subagent_type: "fork", provider: "openai" })
      const resumeResult = await run(tool, { task_id: "ses_existing", provider: "openai" })

      // then
      expect(launches).toHaveLength(0)
      expect(forkResult).toContain("provider")
      expect(resumeResult).toContain("provider")
    })
  })
})
