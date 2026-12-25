import { tool, type PluginInput, type ToolDefinition } from "@opencode-ai/plugin"
import { ALLOWED_AGENTS, CALL_OMO_AGENT_DESCRIPTION } from "./constants"
import type { CallOmoAgentArgs, ToolContextWithMetadata } from "./types"
import type { BackgroundManager } from "../../features/background-agent"
import type { ModelFallbackControllerAccessor } from "../../hooks/model-fallback"
import type { CategoriesConfig, AgentOverrides } from "../../config/schema"
import type { DelegatedModelConfig } from "../../shared/model-resolution-types"
import type { FallbackEntry } from "../../shared/model-requirements"
import { AGENT_MODEL_REQUIREMENTS } from "../../shared/model-requirements"
import { getAgentConfigKey, stripInvisibleAgentCharacters } from "../../shared/agent-display-names"
import { normalizeFallbackModels } from "../../shared/model-resolver"
import { buildFallbackChainFromModels } from "../../shared/fallback-chain-from-models"
import { log, parseModelString } from "../../shared"
import { executeBackground } from "./background-executor"
import { executeSync } from "./sync-executor"
import { resolveCallableAgents } from "./agent-resolver"
import { createOrGetSession } from "./session-creator"
import { processMessages } from "./message-processor"
import { waitForCompletion } from "./completion-poller"
import { applyModelResolution } from "../../agents/builtin-agents/model-resolution"
import { inheritCybersecFallbackChain, inheritCybersecModel, isCybersecModel } from "../../shared/cybersec-inheritance"
import { keepEngineCatalog } from "../../shared/engine-catalog"
import { readSessionModel } from "../delegate-task/fork-subagent"
import { resolveParentContext } from "../delegate-task/parent-context-resolver"
import {
  acceptsTaskModelPicks,
  describeModel,
  fallbacksAfterPick,
  resolveTaskModelPick,
  type TaskModelPickCall,
  withUnusedPickNote,
} from "../delegate-task/task-model-default"

/** Enough to find a session's last turn. */
const NEWEST_MESSAGES = 32

function createSyncExecutorDeps(
  modelFallbackControllerAccessor?: ModelFallbackControllerAccessor,
  waitTimeoutMs?: number,
  handoff?: { readonly manager: BackgroundManager; readonly ms: number | undefined },
) {
  return {
    createOrGetSession,
    waitForCompletion: (...args: Parameters<typeof waitForCompletion>) =>
      waitForCompletion(args[0], args[1], args[2], args[3] ?? waitTimeoutMs, args[4], args[5], args[6]),
    ...(handoff ? { handoff } : {}),
    processMessages,
    setSessionFallbackChain: (sessionID: string, fallbackChain: FallbackEntry[] | undefined) => {
      modelFallbackControllerAccessor?.setSessionFallbackChain(sessionID, fallbackChain)
    },
    clearSessionFallbackChain: (sessionID: string) => {
      modelFallbackControllerAccessor?.clearSessionFallbackChain(sessionID)
    },
  }
}

async function resolveModelAndFallbackChain(args: {
  client: PluginInput["client"]
  subagentType: string
  availableModels: Set<string>
  agentOverrides?: AgentOverrides
  userCategories?: CategoriesConfig
}): Promise<{ model: DelegatedModelConfig | undefined; fallbackChain: FallbackEntry[] | undefined }> {
  const { client, subagentType, availableModels, agentOverrides, userCategories } = args
  const agentConfigKey = getAgentConfigKey(subagentType)
  const agentRequirement = AGENT_MODEL_REQUIREMENTS[agentConfigKey]

  const agentOverride =
    agentOverrides?.[agentConfigKey as keyof AgentOverrides] ??
    (agentOverrides
      ? Object.entries(agentOverrides).find(([key]) => key.toLowerCase() === agentConfigKey)?.[1]
      : undefined)
  const agentCategory = agentOverride?.category ? userCategories?.[agentOverride.category] : undefined
  const explicitModel = agentOverride?.model ?? agentCategory?.model
  const explicitVariant = agentOverride?.variant ?? (agentOverride?.model ? undefined : agentCategory?.variant)
  const registeredAgents = explicitModel
    ? undefined
    : await client.app?.agents?.().catch((error: unknown) => {
        log("[call_omo_agent] Could not read the registered agent model", { agent: subagentType, error: String(error) })
        return undefined
      })
  const registered = registeredAgents?.data?.find((agent) => getAgentConfigKey(agent.name) === agentConfigKey)
  const registeredVariant =
    registered && "variant" in registered && typeof registered.variant === "string" ? registered.variant : undefined
  const preferred = explicitModel ? parseModelString(explicitModel) : registered?.model
  const preferredVariant = explicitModel ? explicitVariant : (agentOverride?.variant ?? registeredVariant)

  const normalizedFallbackModels = normalizeFallbackModels(
    agentOverride?.fallback_models ?? agentCategory?.fallback_models,
  )
  const defaultProviderID = preferred?.providerID ?? agentRequirement?.fallbackChain?.[0]?.providers?.[0] ?? "opencode"
  const builtinFallbackChain = explicitModel ? undefined : agentRequirement?.fallbackChain
  const configuredFallbackChain = buildFallbackChainFromModels(normalizedFallbackModels, defaultProviderID)
  const fallbackChain = configuredFallbackChain ?? builtinFallbackChain
  if (preferred && availableModels.has(`${preferred.providerID}/${preferred.modelID}`)) {
    return { model: preferredVariant ? { ...preferred, variant: preferredVariant } : preferred, fallbackChain }
  }

  if (availableModels.size === 0) return { model: undefined, fallbackChain }

  const resolution =
    applyModelResolution({ availableModels, requirement: { fallbackChain: builtinFallbackChain } }) ??
    applyModelResolution({ availableModels, requirement: { fallbackChain: configuredFallbackChain } })
  const model = resolution ? parseModelString(resolution.model) : undefined
  const variant = agentOverride?.variant ?? resolution?.variant
  return { model: model && variant ? { ...model, variant } : model, fallbackChain }
}

/**
 * Under a parent on `anthropic-cybersec` or `anthropic-restricted`, an anthropic
 * model or fallback entry resolved for the child moves to the parent's provider
 * when listed there
 * (`../../shared/cybersec-inheritance`).
 */
async function inheritParentCybersec(
  client: PluginInput["client"],
  toolCtx: ToolContextWithMetadata,
  agent: string,
  availableModels: ReadonlySet<string>,
  resolved: { model: DelegatedModelConfig | undefined; fallbackChain: FallbackEntry[] | undefined },
): Promise<{ model: DelegatedModelConfig | undefined; fallbackChain: FallbackEntry[] | undefined }> {
  const touchesAnthropic =
    resolved.model?.providerID === "anthropic" ||
    resolved.fallbackChain?.some((entry) => entry.providers.includes("anthropic"))
  if (!touchesAnthropic) return resolved
  const parent = await resolveParentContext(toolCtx, client)
  if (!isCybersecModel(parent.model)) return resolved
  const providerID = parent.model?.providerID
  const context = {
    sessionID: toolCtx.sessionID,
    agent,
    listed: (modelID: string) => availableModels.has(`${providerID}/${modelID}`),
  }
  return {
    model: inheritCybersecModel(parent.model, resolved.model, context),
    fallbackChain: inheritCybersecFallbackChain(parent.model, resolved.fallbackChain, context),
  }
}

export function createCallOmoAgent(
  ctx: PluginInput,
  backgroundManager: BackgroundManager,
  disabledAgents: string[] = [],
  agentOverrides?: AgentOverrides,
  userCategories?: CategoriesConfig,
  modelFallbackControllerAccessor?: ModelFallbackControllerAccessor,
  syncPollTimeoutMs?: number,
  foregroundHandoffMs?: number,
): ToolDefinition {
  const agentDescriptions = ALLOWED_AGENTS.map((name) => `- ${name}: Specialized agent for ${name} tasks`).join("\n")
  const description = CALL_OMO_AGENT_DESCRIPTION.replace("{agents}", agentDescriptions)

  const definition = tool({
    description,
    args: {
      description: tool.schema.string().describe("A short (3-5 words) description of the task"),
      prompt: tool.schema.string().describe("The task for the agent to perform"),
      subagent_type: tool.schema.string().describe("The agent to invoke. Only explore and librarian are allowed."),
      run_in_background: tool.schema
        .boolean()
        .describe(
          "REQUIRED. true: run asynchronously (use background_output to get results), false: run synchronously and wait for completion",
        ),
      session_id: tool.schema.string().describe("Existing Task session to continue").optional(),
    },
    async execute(args: CallOmoAgentArgs, toolContext) {
      const toolCtx = toolContext as ToolContextWithMetadata & TaskModelPickCall
      log(`[call_omo_agent] Starting with agent: ${args.subagent_type}, background: ${args.run_in_background}`)

      if (typeof args.subagent_type !== "string" || args.subagent_type.trim() === "") {
        return "Error: subagent_type is required."
      }

      const callableAgents = await resolveCallableAgents(ctx.client)

      // Strip ZWSP and case-insensitive agent validation - allows "Explore", "EXPLORE", "explore" etc.
      const strippedAgentType = stripInvisibleAgentCharacters(args.subagent_type)
      if (!callableAgents.some((name) => name.toLowerCase() === strippedAgentType.toLowerCase())) {
        return `Error: Invalid agent type "${args.subagent_type}". Only ${callableAgents.join(", ")} are allowed.`
      }

      const normalizedAgent = strippedAgentType.toLowerCase()
      args = { ...args, subagent_type: normalizedAgent }
      const runSync = (
        fallbackChain: FallbackEntry[] | undefined,
        model: DelegatedModelConfig,
        reservation?: Awaited<ReturnType<BackgroundManager["reserveSubagentSpawn"]>>,
      ): Promise<string> =>
        executeSync(
          args,
          toolCtx,
          ctx,
          createSyncExecutorDeps(modelFallbackControllerAccessor, syncPollTimeoutMs, {
            manager: backgroundManager,
            ms: foregroundHandoffMs,
          }),
          fallbackChain,
          reservation,
          model,
        )

      // Check if agent is disabled
      if (
        disabledAgents.some((disabled) => stripInvisibleAgentCharacters(disabled).toLowerCase() === normalizedAgent)
      ) {
        return `Error: Agent "${normalizedAgent}" is disabled via disabled_agents configuration. Remove it from disabled_agents in your .omo/omo.jsonc to use it.`
      }

      if (args.run_in_background && args.session_id) {
        return `Error: session_id is not supported in background mode. Use run_in_background=false to continue an existing session.`
      }

      // A continued session stays on the model and effort of its last turn, without the fallbacks of a new launch, as in
      // `task`. Only a session without a turn gets a model below.
      if (args.session_id) {
        let last: DelegatedModelConfig | undefined
        try {
          last = await readSessionModel(ctx.client, args.session_id, NEWEST_MESSAGES)
        } catch (error) {
          return `Error: Could not read the model session ${args.session_id} runs on: ${error instanceof Error ? error.message : String(error)}`
        }
        // Without a variant OpenCode would apply the agent's own, so the model's default is asked for by name.
        if (last) return await runSync(undefined, { ...last, variant: last.variant ?? "default" })
      }

      const catalog = await ctx.client.config?.providers?.().catch((error: unknown) => {
        log("[call_omo_agent] Could not read configured models", { agent: normalizedAgent, error: String(error) })
        return undefined
      })
      if (!catalog?.data) return `Error: Could not read configured models for agent "${normalizedAgent}".`
      keepEngineCatalog(ctx.client, catalog)
      const availableModels = new Set(
        catalog.data.providers.flatMap(({ id, models }) => Object.keys(models).map((modelID) => `${id}/${modelID}`)),
      )
      const resolved = await resolveModelAndFallbackChain({
        client: ctx.client,
        subagentType: normalizedAgent,
        availableModels,
        agentOverrides,
        userCategories,
      })
      const pick = args.session_id
        ? undefined
        : await resolveTaskModelPick(toolCtx, { kind: "agent", name: normalizedAgent }, ctx.client)
      const { model: resolvedModel, fallbackChain } =
        pick?.kind === "used"
          ? { model: pick.model, fallbackChain: fallbacksAfterPick(pick.model, resolved) }
          : await inheritParentCybersec(ctx.client, toolCtx, normalizedAgent, availableModels, resolved)
      if (!resolvedModel) {
        return withUnusedPickNote(`Error: No configured model is available for agent "${normalizedAgent}".`, pick)
      }
      const noted = (result: string): string => withUnusedPickNote(result, pick, describeModel(resolvedModel))

      if (args.run_in_background) {
        return noted(
          await executeBackground(args, toolCtx, backgroundManager, ctx.client, fallbackChain, resolvedModel),
        )
      }

      if (!args.session_id) {
        let spawnReservation: Awaited<ReturnType<BackgroundManager["reserveSubagentSpawn"]>> | undefined
        try {
          spawnReservation = await backgroundManager.reserveSubagentSpawn(toolCtx.sessionID)
          return noted(await runSync(fallbackChain, resolvedModel, spawnReservation))
        } catch (error) {
          spawnReservation?.rollback()
          return `Error: ${error instanceof Error ? error.message : String(error)}`
        }
      }

      return await runSync(fallbackChain, resolvedModel)
    },
  })
  return acceptsTaskModelPicks(definition)
}
