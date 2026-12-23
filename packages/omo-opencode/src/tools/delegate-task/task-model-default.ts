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

export type TaskModelDefaultResolution =
  | { readonly kind: "used"; readonly agent: string; readonly model: DelegatedModelConfig }
  /** Something is saved, or may be, and this task cannot run on it. */
  | { readonly kind: "unused"; readonly saved?: string; readonly reason: string }

/** The saved default for this task, undefined when the session has none. */
export async function resolveTaskModelDefault(
  context: TaskModelDefaultContext,
  executor: ExecutorContext,
  category: { readonly categoryName: string; readonly availableModels: ReadonlySet<string> },
): Promise<TaskModelDefaultResolution | undefined> {
  if (context.capability.version !== 1) return undefined

  let saved: string | undefined
  const unused = (reason: string): TaskModelDefaultResolution => {
    log("[task] The session subtask default was not used", { category: category.categoryName, saved, reason })
    return { kind: "unused", ...(saved === undefined ? {} : { saved }), reason }
  }
  try {
    const profile = await context.capability.resolve({ kind: "category", name: category.categoryName })
    if (!profile) return undefined
    saved = [profile.agent, profile.model, profile.variant].filter((part) => part !== null).join(" ")
    if (category.availableModels.size === 0) return unused("the list of available models is empty")
    if (!category.availableModels.has(profile.model)) return unused(`${profile.model} is not available`)

    const separator = profile.model.indexOf("/")
    if (separator < 1 || separator === profile.model.length - 1) return unused(`"${profile.model}" is not a provider/model name`)
    const providerID = profile.model.slice(0, separator)
    const modelID = profile.model.slice(separator + 1)
    if (profile.variant !== null) {
      const variants = findProviderModelMetadata(providerID, modelID, readProviderModelsCache())?.variants
      if (!variants) return unused(`the variants of ${profile.model} are not known`)
      if (!Object.hasOwn(variants, profile.variant)) return unused(`${profile.model} has no variant "${profile.variant}"`)
    }
    // OpenCode gives a prompt without a variant its agent's own, so the model's default is asked for by name.
    const model = { providerID, modelID, variant: profile.variant ?? "default" }
    if (profile.agent === null) return { kind: "used", agent: SISYPHUS_JUNIOR_AGENT, model }

    const options = { allowSisyphusJuniorDirect: true }
    const preflight = validateSubagentRequest({ subagent_type: profile.agent }, context.parentAgent, "", options)
    if (preflight.kind === "invalid") return unused(`agent "${profile.agent}" cannot run this task`)
    const match = await resolveSubagentAgentMatch(preflight.agentName, executor, options)
    return match.kind === "matched"
      ? { kind: "used", agent: match.agentToUse, model }
      : unused(`agent "${profile.agent}" cannot run this task`)
  } catch (error) {
    if (!(error instanceof Error)) throw error
    return unused(error.message)
  }
}

/** The line that tells the caller its saved default was passed over, and what the task got instead. */
export function unusedTaskModelDefaultNote(
  unused: { readonly saved?: string; readonly reason: string },
  model: DelegatedModelConfig | undefined,
): string {
  const ranOn = model
    ? `${model.providerID}/${model.modelID}${model.variant ? ` ${model.variant}` : ""}`
    : "OpenCode's default model"
  const what = unused.saved === undefined ? "Saved subtask default could not be read" : `Saved subtask default ${unused.saved} not used`
  return `${what}: ${unused.reason}; using ${ranOn}.`
}
