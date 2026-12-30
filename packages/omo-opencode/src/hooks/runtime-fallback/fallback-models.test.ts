import { afterEach, describe, expect, test } from "bun:test"

import { getFallbackModelsForSession } from "./fallback-models"
import { detectAgentFromSession, resolveAgentForSession } from "./agent-resolver"
import { SessionCategoryRegistry } from "../../shared/session-category-registry"
import { ProviderPinRegistry } from "../../shared/provider-pin-registry"
import { clearDelegatedChildSessionBootstrap, registerDelegatedChildSessionBootstrap } from "../../shared/delegated-child-session-bootstrap"
import { subagentSessions } from "../../features/claude-code-session-state"
import { clearSessionModel, setParent, setSessionModel } from "../../shared/session-model-state"
import { createDelegateTask } from "../../tools/delegate-task/tools"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"

describe("runtime-fallback fallback-models", () => {
  afterEach(() => {
    SessionCategoryRegistry.clear()
  })

  test("uses category fallback_models when session category is registered", () => {
    //#given
    const sessionID = "ses_runtime_fallback_category"
    SessionCategoryRegistry.register(sessionID, "quick")
    const pluginConfig = unsafeTestValue({
      categories: {
        quick: {
          fallback_models: ["openai/gpt-5.5", "anthropic/claude-opus-4-7"],
        },
      },
    })

    //#when
    const result = getFallbackModelsForSession(sessionID, undefined, pluginConfig)

    //#then
    expect(result).toEqual(["openai/gpt-5.5", "anthropic/claude-opus-4-7"])
  })

  test("returns no fallback models for a session pinned to a provider", () => {
    //#given
    const sessionID = "ses_runtime_fallback_provider_pinned"
    SessionCategoryRegistry.register(sessionID, "quick")
    ProviderPinRegistry.register(sessionID, "openai")
    const pluginConfig = unsafeTestValue({
      categories: { quick: { fallback_models: ["anthropic/claude-opus-4-7"] } },
      agents: { "sisyphus-junior": { fallback_models: ["anthropic/claude-opus-4-7"] } },
    })

    //#when
    const result = getFallbackModelsForSession(sessionID, "sisyphus-junior", pluginConfig)
    ProviderPinRegistry.remove(sessionID)

    //#then
    expect(result).toEqual([])
  })

  test("uses agent-specific fallback_models when agent is resolved", () => {
    //#given
    const pluginConfig = unsafeTestValue({
      agents: {
        oracle: {
          fallback_models: ["openai/gpt-5.5", "anthropic/claude-opus-4-7"],
        },
      },
    })

    //#when
    const result = getFallbackModelsForSession("ses_runtime_fallback_agent", "oracle", pluginConfig)

    //#then
    expect(result).toEqual(["openai/gpt-5.5", "anthropic/claude-opus-4-7"])
  })

  test("inherits prometheus fallback_models for a replaced plan agent by default", () => {
    //#given
    const pluginConfig = unsafeTestValue({
      agents: {
        plan: {},
        prometheus: {
          fallback_models: ["openai/gpt-5.5", "anthropic/claude-opus-4-7"],
        },
      },
    })

    //#when
    const result = getFallbackModelsForSession("ses_runtime_fallback_plan", "plan", pluginConfig)

    //#then
    expect(result).toEqual(["openai/gpt-5.5", "anthropic/claude-opus-4-7"])
  })

  test("uses explicit plan fallback_models before prometheus inheritance", () => {
    //#given
    const pluginConfig = unsafeTestValue({
      agents: {
        plan: {
          fallback_models: ["openai/gpt-5.4"],
        },
        prometheus: {
          fallback_models: ["openai/gpt-5.5"],
        },
      },
    })

    //#when
    const result = getFallbackModelsForSession("ses_runtime_fallback_plan", "plan", pluginConfig)

    //#then
    expect(result).toEqual(["openai/gpt-5.4"])
  })

  test("explicit empty plan fallback_models suppresses prometheus inheritance", () => {
    //#given
    const pluginConfig = unsafeTestValue({
      agents: {
        plan: {
          fallback_models: [],
        },
        prometheus: {
          fallback_models: ["openai/gpt-5.5"],
        },
      },
    })

    //#when
    const result = getFallbackModelsForSession("ses_runtime_fallback_plan", "plan", pluginConfig)

    //#then
    expect(result).toEqual([])
  })

  test.each([{ planner_enabled: false }, { replace_plan: false }, { disabled: true }])(
    "does not inherit prometheus fallback_models when plan replacement is disabled: %#",
    (sisyphusAgent) => {
      //#given
      const pluginConfig = unsafeTestValue({
        sisyphus_agent: sisyphusAgent,
        agents: {
          plan: {},
          prometheus: {
            fallback_models: ["openai/gpt-5.5"],
          },
        },
      })

      //#when
      const result = getFallbackModelsForSession("ses_runtime_fallback_plan", "plan", pluginConfig)

      //#then
      expect(result).toEqual([])
    },
  )

  test("does not fall back to another agent chain when agent cannot be resolved", () => {
    //#given
    const pluginConfig = unsafeTestValue({
      agents: {
        sisyphus: {
          fallback_models: ["quotio/gpt-5.5", "quotio/glm-5", "quotio/kimi-k2.5"],
        },
        oracle: {
          fallback_models: ["openai/gpt-5.5", "anthropic/claude-opus-4-7"],
        },
      },
    })

    //#when
    const result = getFallbackModelsForSession("ses_runtime_fallback_unknown", undefined, pluginConfig)

    //#then
    expect(result).toEqual([])
  })

  // #8402 — general agent must resolve fallback_models like any other named agent
  test("resolves fallback_models for general agent via normalizeAgentName (#8402)", () => {
    //#given
    const pluginConfig = unsafeTestValue({
      agents: {
        general: {
          fallback_models: ["openai/gpt-5.5"],
        },
      },
    })

    //#when
    const sessionID = "ses_any_session"
    const agent = resolveAgentForSession(sessionID, "general")
    const result = getFallbackModelsForSession(sessionID, agent, pluginConfig)

    //#then
    expect(result).toEqual(["openai/gpt-5.5"])
  })

  test("does not infer general from an opaque session ID substring", () => {
    //#given
    const sessionID = "ses_abcdefgeneral012345"

    //#when
    const agent = detectAgentFromSession(sessionID)

    //#then
    expect(agent).toBeUndefined()
  })

  test("explicit agent takes precedence over a general token in the session ID", () => {
    //#given
    const sessionID = "ses-general-storage"

    //#when
    const agent = resolveAgentForSession(sessionID, "oracle")

    //#then
    expect(agent).toBe("oracle")
  })
})

describe("runtime-fallback models of a child whose parent is on a loaner tier", () => {
  const sessionID = "ses_runtime_fallback_tier"
  const pluginConfig = unsafeTestValue({
    agents: {
      explore: {
        fallback_models: [
          "openai/gpt-6.2-sol",
          { model: "anthropic/claude-opus-5-5", variant: "high" },
          "openai/gpt-7-unlisted",
          "google/gemini-4",
          "openai-prioritized/gpt-6.2-sol",
        ],
      },
    },
  })
  const plain = getFallbackModelsForSession("ses_plain", "explore", pluginConfig)

  /** The process learns the engine's models from the engine itself, when a launch asks for them. */
  async function launchFromTierParent(): Promise<void> {
    const tool = createDelegateTask(
      unsafeTestValue({
        manager: {
          launch: async () => ({ id: "bg_1", sessionId: sessionID, status: "running", agent: "explore" }),
          getTask: () => undefined,
        },
        client: {
          app: { agents: async () => ({ data: [{ name: "explore", mode: "subagent" }] }) },
          config: {
            get: async () => ({ data: {} }),
            providers: async () => ({
              data: {
                providers: [
                  { id: "openai-unrestricted", models: { "gpt-6.2-sol": {} } },
                  { id: "anthropic-unrestricted", models: { "claude-opus-5-5": {} } },
                ],
              },
            }),
          },
          session: {
            message: async () => ({ data: { info: { role: "assistant", providerID: "openai-unrestricted", modelID: "gpt-6.2-sol" } } }),
            messages: async () => ({ data: [] }),
            get: async () => ({ data: {} }),
          },
        },
        directory: "/tmp",
        agentOverrides: { explore: { model: "openai/gpt-6.2-sol" } },
        connectedProvidersOverride: null,
        availableModelsOverride: new Set(["openai/gpt-6.2-sol"]),
      }),
    )
    await tool.execute(
      unsafeTestValue({ description: "t", prompt: "p", load_skills: [], subagent_type: "explore", run_in_background: true }),
      unsafeTestValue({ sessionID: "ses_parent", messageID: "msg_parent", agent: "sisyphus", abort: new AbortController().signal }),
    )
  }

  afterEach(() => {
    subagentSessions.delete(sessionID)
    clearSessionModel(sessionID)
    clearSessionModel("ses_parent")
    clearDelegatedChildSessionBootstrap(sessionID)
  })

  test.each(["openai-unrestricted", "openai"])("name the parent's tier for listed models, and leave the rest (child on %s)", async (child) => {
    await launchFromTierParent()
    subagentSessions.add(sessionID)
    setSessionModel(sessionID, { providerID: child, modelID: "gpt-6.2-sol" })
    setParent(sessionID, { sessionID: "ses_parent", providerID: "anthropic-unrestricted" })
    expect(getFallbackModelsForSession(sessionID, "explore", pluginConfig)).toEqual(
      plain.map((model) =>
        model.startsWith("openai/gpt-6.2-sol") ? model.replace("openai/", "openai-unrestricted/")
        : model.startsWith("anthropic/") ? model.replace("anthropic/", "anthropic-unrestricted/") : model),
    )
  })

  test("stay as configured under a plain or unknown parent, also for a child picked on a tier, and for a session nobody launched", async () => {
    await launchFromTierParent()
    subagentSessions.add(sessionID)
    setSessionModel(sessionID, { providerID: "openai-unrestricted", modelID: "gpt-6.2-sol" })
    expect(getFallbackModelsForSession(sessionID, "explore", pluginConfig)).toEqual(plain)
    setParent(sessionID, { sessionID: "ses_parent", providerID: "openai" })
    expect(getFallbackModelsForSession(sessionID, "explore", pluginConfig)).toEqual(plain)
    subagentSessions.delete(sessionID)
    setParent(sessionID, { sessionID: "ses_parent", providerID: "openai-unrestricted" })
    expect(getFallbackModelsForSession(sessionID, "explore", pluginConfig)).toEqual(plain)
  })

  test("leave the tier with the parent while the child still runs", async () => {
    await launchFromTierParent()
    subagentSessions.add(sessionID)
    setParent(sessionID, { sessionID: "ses_parent", providerID: "openai-unrestricted" })
    expect(getFallbackModelsForSession(sessionID, "explore", pluginConfig)).not.toEqual(plain)
    setSessionModel("ses_parent", { providerID: "openai", modelID: "gpt-6.2-sol" })
    expect(getFallbackModelsForSession(sessionID, "explore", pluginConfig)).toEqual(plain)
  })

  test("of a round-robin category leave it too, and one whose tier somebody configured stays", async () => {
    await launchFromTierParent()
    subagentSessions.add(sessionID)
    registerDelegatedChildSessionBootstrap({
      sessionID, promptText: "p", category: "quick", parent: { sessionID: "ses_parent", providerID: "openai-unrestricted" },
      fallbackChain: [
        { providers: ["anthropic-unrestricted"], model: "claude-opus-5-5", inheritedTier: "unrestricted" },
        { providers: ["openai-unrestricted"], model: "gpt-6.2-sol" },
      ],
    })
    const roundRobin = unsafeTestValue<typeof pluginConfig>({ categories: { quick: { models_distribution: "round_robin" } } })
    const models = () => getFallbackModelsForSession(sessionID, undefined, roundRobin)
    expect(models()).toEqual(["anthropic-unrestricted/claude-opus-5-5", "openai-unrestricted/gpt-6.2-sol"])
    setSessionModel("ses_parent", { providerID: "openai", modelID: "gpt-6.2-sol" })
    expect(models()).toEqual(["anthropic/claude-opus-5-5", "openai-unrestricted/gpt-6.2-sol"])
    clearSessionModel("ses_parent")
    setParent(sessionID, { sessionID: "ses_parent" })
    expect(models()).toEqual(["anthropic/claude-opus-5-5", "openai-unrestricted/gpt-6.2-sol"])
  })
})
