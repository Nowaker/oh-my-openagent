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
import { readContinuedModel } from "./continued-model"
import { createOrGetSession } from "./session-creator"
import { processMessages } from "./message-processor"
import { waitForCompletion } from "./completion-poller"
import { applyModelResolution } from "../../agents/builtin-agents/model-resolution"
import { readEngineCatalog } from "../../shared/engine-catalog"
import { loadEngineModels } from "../../shared/engine-models"
import { placeLaunch } from "../../shared/launch-placement"
import {
  isClaudeOnlyRoute,
  loanerTier,
  plainProvider,
  providerOnTier,
  replaceProviders,
  withNote,
} from "../../shared/provider-inheritance"
import { placeContinuation } from "../delegate-task/continuation-tier"
import { resolveParentContext } from "../delegate-task/parent-context-resolver"
import {
  acceptsTaskModelPicks,
  describeModel,
  fallbacksAfterPick,
  resolveTaskModelPick,
  type TaskModelPickCall,
  withUnusedPickNote,
} from "../delegate-task/task-model-default"

function createSyncExecutorDeps(
  modelFallbackControllerAccessor?: ModelFallbackControllerAccessor,
  waitTimeoutMs?: number,
  handoff?: { readonly manager: BackgroundManager; readonly ms: number | undefined },
) {
  return {
    createOrGetSession,
    waitForCompletion,
    ...(waitTimeoutMs !== undefined ? { waitLimitMs: waitTimeoutMs } : {}),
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

/** A new child follows its parent's provider and tier (`../../shared/provider-inheritance`). */
async function placeNew(
  client: PluginInput["client"],
  toolCtx: ToolContextWithMetadata,
  agent: string,
  resolved: ResolvedRoute,
): Promise<ResolvedRoute> {
  const providers = [resolved.model?.providerID, ...(resolved.fallbackChain ?? []).flatMap((entry) => entry.providers)]
  if (!providers.some((provider) => provider !== undefined && plainProvider(provider) !== undefined)) return resolved
  const { model: parent } = await resolveParentContext(toolCtx, client)
  return placeLaunch({ client, parent, ...resolved, sessionID: toolCtx.sessionID, agent })
}

/**
 * A continued session keeps the model and effort of its last turn, `current`. Only its provider follows the parent, unless
 * someone else moved the session or it is stored on accounts of its own (`../delegate-task/continuation-tier`).
 */
async function placeContinued(
  client: PluginInput["client"],
  toolCtx: ToolContextWithMetadata,
  agent: string,
  sessionID: string,
  current: DelegatedModelConfig | undefined,
  setting: ResolvedRoute,
  pins: { agentOverrides?: AgentOverrides; userCategories?: CategoriesConfig },
): Promise<ResolvedRoute> {
  const { model: parent } = await resolveParentContext(toolCtx, client)
  // Nobody picked the fallbacks of a picked model, so they go where the parent is.
  const tier = current?.picked ? undefined : loanerTier(current?.providerID)
  const listed = await loadEngineModels(client)
  // The setting names plain providers, but the child's fallbacks belong where the child ran last.
  const onLastTier = (provider: string, model: string): string => {
    const target = plainProvider(provider) === provider ? providerOnTier(provider, tier) : provider
    return target === provider || listed(model, target) ? target : provider
  }
  const { model } = setting
  const fallbacks = {
    model: model && { ...model, providerID: onLastTier(model.providerID, model.modelID) },
    fallbackChain: setting.fallbackChain && replaceProviders(setting.fallbackChain, onLastTier),
  }
  const fallbackChain = current ? fallbacksAfterPick(current, fallbacks) : fallbacks.fallbackChain
  const placement = await placeContinuation({ client, sessionID, parent, current, agent, category: undefined, pins })
  // Under a cybersec or restricted parent only a child on a tier or on accounts of its own is placed; any other
  // follows like a new one.
  if (tier || placement.moved || !isClaudeOnlyRoute(parent?.providerID)) {
    return { model: placement.model, fallbackChain: placement.placeChain(fallbackChain), note: placement.note }
  }
  return placeLaunch({ client, parent, model: current, fallbackChain, sessionID: toolCtx.sessionID, agent })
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
        model: DelegatedModelConfig | undefined,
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

      const read = args.session_id ? await readContinuedModel(ctx.client, args.session_id) : "new"
      const continued = read === "new" ? undefined : read

      const catalog = await readEngineCatalog(ctx.client)
      // A continued session has its model; the catalog only serves its fallbacks and tells where it can move.
      if (!catalog && continued) return await runSync(undefined, continued.model)
      if (!catalog) return `Error: Could not read configured models for agent "${normalizedAgent}".`
      const availableModels = new Set(
        [...catalog].flatMap(([id, models]) => [...models.keys()].map((modelID) => `${id}/${modelID}`)),
      )
      const resolved = await resolveModelAndFallbackChain({
        client: ctx.client,
        subagentType: normalizedAgent,
        availableModels,
        agentOverrides,
        userCategories,
      })
      if (continued && args.session_id) {
        // The session keeps its model and effort. The agent's setting only supplies what comes after a failure.
        const { model, fallbackChain, note } = await placeContinued(
          ctx.client, toolCtx, normalizedAgent, args.session_id, continued.model, resolved, { agentOverrides, userCategories },
        )
        return withNote(await runSync(fallbackChain, model), note)
      }
      const pick = args.session_id
        ? undefined
        : await resolveTaskModelPick(toolCtx, { kind: "agent", name: normalizedAgent }, ctx.client)
      const { model: resolvedModel, fallbackChain, note } = await placeNew(
        ctx.client,
        toolCtx,
        normalizedAgent,
        pick?.kind === "used" ? { model: pick.model, fallbackChain: fallbacksAfterPick(pick.model, resolved) } : resolved,
      )
      if (!resolvedModel) {
        return withUnusedPickNote(`Error: No configured model is available for agent "${normalizedAgent}".`, pick)
      }
      const noted = (result: string): string => withNote(withUnusedPickNote(result, pick, describeModel(resolvedModel)), note)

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
