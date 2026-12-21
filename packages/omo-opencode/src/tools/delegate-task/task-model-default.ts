import type { ToolDefinition } from "@opencode-ai/plugin"
import { findProviderModelMetadata, readProviderModelsCache } from "../../shared/connected-providers-cache"
import { log } from "../../shared/logger"
import type { ExecutorContext, ParentContext } from "./executor-types"
import { SISYPHUS_JUNIOR_AGENT } from "./sisyphus-junior-agent"
import { resolveSubagentAgentMatch } from "./subagent-agent-match"
import { validateSubagentRequest } from "./subagent-request-preflight"
import type { DelegatedModelConfig, ToolContextWithMetadata } from "./types"

type TaskModelDefault = {
  readonly version: 1
  resolve(request: { readonly kind: "category"; readonly name: string }): Promise<
    { readonly agent: string | null; readonly model: string; readonly variant: string | null } | undefined
  >
}

// The published v1 SDK does not yet carry these additive engine fields.
export type DelegateTaskDefinition = ToolDefinition & { readonly taskModelDefault: 1 }
export type DelegateTaskContext = ToolContextWithMetadata & { readonly taskModelDefault?: TaskModelDefault }

export type TaskModelDefaultContext = {
  readonly capability: TaskModelDefault
  readonly parentAgent: ParentContext["agent"]
}

export async function resolveTaskModelDefault(
  context: TaskModelDefaultContext,
  executor: ExecutorContext,
  category: { readonly categoryName: string; readonly availableModels: ReadonlySet<string> },
): Promise<{ readonly agent: string; readonly model: DelegatedModelConfig } | undefined> {
  if (context.capability.version !== 1) return undefined

  try {
    const profile = await context.capability.resolve({ kind: "category", name: category.categoryName })
    if (!profile || !category.availableModels.has(profile.model)) return undefined

    const separator = profile.model.indexOf("/")
    if (separator < 1 || separator === profile.model.length - 1) return undefined
    const providerID = profile.model.slice(0, separator)
    const modelID = profile.model.slice(separator + 1)
    if (profile.variant !== null) {
      const variants = findProviderModelMetadata(providerID, modelID, readProviderModelsCache())?.variants
      if (!variants || !Object.hasOwn(variants, profile.variant)) return undefined
    }
    const model = { providerID, modelID, variant: profile.variant ?? undefined }
    if (profile.agent === null) return { agent: SISYPHUS_JUNIOR_AGENT, model }

    const options = { allowSisyphusJuniorDirect: true }
    const preflight = validateSubagentRequest({ subagent_type: profile.agent }, context.parentAgent, "", options)
    if (preflight.kind === "invalid") return undefined
    const match = await resolveSubagentAgentMatch(preflight.agentName, executor, options)
    return match.kind === "matched" ? { agent: match.agentToUse, model } : undefined
  } catch (error) {
    if (!(error instanceof Error)) throw error
    log("[task] Could not resolve the session subtask default", { category: category.categoryName, error: error.message })
    return undefined
  }
}
