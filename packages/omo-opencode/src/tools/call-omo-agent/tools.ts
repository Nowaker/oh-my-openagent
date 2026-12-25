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
import { rememberEngineModels } from "../../shared/engine-models"
import {
  inheritProviderFallbackChain,
  inheritProviderModel,
  isClaudeOnlyRoute,
  loanerTier,
  plainProvider,
  providerOnTier,
  replaceProviders,
  unlistedModelNote,
  withNote,
  type ModelListed,
} from "../../shared/provider-inheritance"
import { placeContinuation, readChildModel } from "../delegate-task/continuation-tier"
import { resolveParentContext } from "../delegate-task/parent-context-resolver"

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

type ResolvedRoute = {
  model: DelegatedModelConfig | undefined
  fallbackChain: FallbackEntry[] | undefined
  note?: string
}

/**
 * The child follows its parent's provider and tier (`../../shared/provider-inheritance`); a continued session only
 * unless someone else moved it (`../delegate-task/continuation-tier`).
 */
async function followParent(
  client: PluginInput["client"],
  toolCtx: ToolContextWithMetadata,
  agent: string,
  continuedSessionID: string | undefined,
  resolved: ResolvedRoute,
  config: { agentOverrides?: AgentOverrides; userCategories?: CategoriesConfig; listed: ModelListed },
): Promise<ResolvedRoute> {
  const providers = [resolved.model?.providerID, ...(resolved.fallbackChain ?? []).flatMap((entry) => entry.providers)]
  if (!providers.some((provider) => provider !== undefined && plainProvider(provider) !== undefined)) return resolved
  const { model: parent } = await resolveParentContext(toolCtx, client)
  // The configured model is the child's, but where a continued child runs now is what its last message says.
  const tier = continuedSessionID && loanerTier((await readChildModel(client, continuedSessionID, "desc"))?.providerID)
  // Under a cybersec or restricted parent only a child on a tier is placed; any other follows like a new one.
  if (continuedSessionID && (tier || !isClaudeOnlyRoute(parent?.providerID))) {
    const onLastTier = (provider: string, model: string): string => {
      const target = plainProvider(provider) === provider ? providerOnTier(provider, tier) : provider
      return target === provider || config.listed(model, target) ? target : provider
    }
    const { model, fallbackChain } = resolved
    const placement = await placeContinuation({
      client,
      sessionID: continuedSessionID,
      parent,
      current: model && { ...model, providerID: onLastTier(model.providerID, model.modelID) },
      agent,
      category: undefined,
      pins: config,
    })
    return {
      model: placement.model,
      fallbackChain: placement.placeChain(fallbackChain && replaceProviders(fallbackChain, onLastTier)),
      note: placement.note,
    }
  }
  const context = { sessionID: toolCtx.sessionID, agent, listed: config.listed }
  const model = inheritProviderModel(parent, resolved.model, context)
  return {
    model,
    fallbackChain: inheritProviderFallbackChain(parent, resolved.fallbackChain, context),
    note: unlistedModelNote(parent, resolved.model, model),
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

  return tool({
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
      const toolCtx = toolContext as ToolContextWithMetadata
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

      // Check if agent is disabled
      if (
        disabledAgents.some((disabled) => stripInvisibleAgentCharacters(disabled).toLowerCase() === normalizedAgent)
      ) {
        return `Error: Agent "${normalizedAgent}" is disabled via disabled_agents configuration. Remove it from disabled_agents in your .omo/omo.jsonc to use it.`
      }

      if (args.run_in_background && args.session_id) {
        return `Error: session_id is not supported in background mode. Use run_in_background=false to continue an existing session.`
      }

      const catalog = await ctx.client.config?.providers?.().catch((error: unknown) => {
        log("[call_omo_agent] Could not read configured models", { agent: normalizedAgent, error: String(error) })
        return undefined
      })
      if (!catalog?.data) return `Error: Could not read configured models for agent "${normalizedAgent}".`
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
      const { model: resolvedModel, fallbackChain, note } = await followParent(
        ctx.client,
        toolCtx,
        normalizedAgent,
        args.session_id,
        resolved,
        { agentOverrides, userCategories, listed: rememberEngineModels(availableModels) },
      )
      if (!resolvedModel) {
        return `Error: No configured model is available for agent "${normalizedAgent}".`
      }

      if (args.run_in_background) {
        return withNote(
          await executeBackground(args, toolCtx, backgroundManager, ctx.client, fallbackChain, resolvedModel),
          note,
        )
      }

      if (!args.session_id) {
        let spawnReservation: Awaited<ReturnType<BackgroundManager["reserveSubagentSpawn"]>> | undefined
        try {
          spawnReservation = await backgroundManager.reserveSubagentSpawn(toolCtx.sessionID)
          return withNote(
            await executeSync(
              args,
              toolCtx,
              ctx,
              createSyncExecutorDeps(modelFallbackControllerAccessor, syncPollTimeoutMs, {
                manager: backgroundManager,
                ms: foregroundHandoffMs,
              }),
              fallbackChain,
              spawnReservation,
              resolvedModel,
            ),
            note,
          )
        } catch (error) {
          spawnReservation?.rollback()
          return `Error: ${error instanceof Error ? error.message : String(error)}`
        }
      }

      return withNote(
        await executeSync(
          args,
          toolCtx,
          ctx,
          createSyncExecutorDeps(modelFallbackControllerAccessor, syncPollTimeoutMs, {
            manager: backgroundManager,
            ms: foregroundHandoffMs,
          }),
          fallbackChain,
          undefined,
          resolvedModel,
        ),
        note,
      )
    },
  })
}
