import type { ToolDefinition } from "@opencode-ai/plugin"
import { getAgentConfigKey } from "../../shared/agent-display-names"
import { readEngineCatalog } from "../../shared/engine-catalog"
import { log } from "../../shared/logger"
import type { FallbackEntry } from "../../shared/model-requirements"
import type { DelegatedModelConfig } from "./types"

/** What a person picks a model for: a category, or an agent by its config key. */
export type TaskModelTarget = { readonly kind: "category" | "agent"; readonly name: string }

/** The engine's lookup of the models picked for this session's subtasks. The published SDK does not have it yet. */
export type TaskModelDefault = {
  readonly version: 2
  /** `variant: null` is the model's own default; undefined means that nothing is picked. */
  resolve(target: TaskModelTarget): Promise<{ readonly model: string; readonly variant: string | null } | undefined>
}

export type TaskModelPick =
  | { readonly kind: "used"; readonly model: DelegatedModelConfig }
  /** Something is picked, or may be, and the task cannot run on it. */
  | { readonly kind: "unused"; readonly picked?: string; readonly reason: string }

/** The agents a session is run by, and the one behind every category: nobody picks a subtask model for them. */
const AGENTS_WITHOUT_PICK: ReadonlySet<string> = new Set([
  "sisyphus",
  "hephaestus",
  "prometheus",
  "atlas",
  "sisyphus-junior",
])
const RESOLVE_DEADLINE_MS = 2_000

export function canPickModelFor(agentName: string): boolean {
  return !AGENTS_WITHOUT_PICK.has(getAgentConfigKey(agentName))
}

/** Tells the engine to offer its lookup to this tool. */
export function acceptsTaskModelPicks<T extends ToolDefinition>(definition: T): T & { readonly taskModelDefault: 2 } {
  return { ...definition, taskModelDefault: 2 }
}

async function withDeadline<T>(answer: Promise<T>): Promise<T> {
  let deadline: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    deadline = setTimeout(() => reject(new Error(`no answer in ${RESOLVE_DEADLINE_MS} ms`)), RESOLVE_DEADLINE_MS)
  })
  try {
    return await Promise.race([answer, late])
  } finally {
    clearTimeout(deadline)
  }
}

/** The model picked for this target, undefined when there is none or the engine offers no lookup. */
export async function resolveTaskModelPick(
  lookup: TaskModelDefault | undefined,
  target: TaskModelTarget,
  client: unknown,
): Promise<TaskModelPick | undefined> {
  if (lookup?.version !== 2 || (target.kind === "agent" && !canPickModelFor(target.name))) return undefined

  let picked: string | undefined
  const unused = (reason: string): TaskModelPick => {
    log("[task] The picked subtask model was not used", { ...target, picked, reason })
    return { kind: "unused", ...(picked === undefined ? {} : { picked }), reason }
  }
  try {
    const pick = await withDeadline(lookup.resolve(target))
    if (!pick) return undefined
    const { model, variant } = pick
    picked = variant === null ? model : `${model} ${variant}`

    const separator = model.indexOf("/")
    if (separator < 1 || separator === model.length - 1) return unused(`"${model}" is not a provider/model name`)
    const providerID = model.slice(0, separator)
    const modelID = model.slice(separator + 1)
    const catalog = await readEngineCatalog(client)
    if (!catalog) return unused("the models of this machine could not be read")
    const variants = catalog.get(providerID)?.get(modelID)
    if (!variants) return unused(`${model} is not available on this machine`)
    if (variant !== null && !variants.includes(variant)) return unused(`${model} has no variant "${variant}"`)
    // OpenCode gives a prompt without a variant its agent's own, so the model's default is asked for by name.
    return { kind: "used", model: { providerID, modelID, variant: variant ?? "default" } }
  } catch (error) {
    return unused(error instanceof Error ? error.message : String(error))
  }
}

/** The fallbacks of a task on a picked model: what the setting would have run on first, then the setting's own. */
export function fallbacksAfterPick(
  pick: DelegatedModelConfig,
  setting: { readonly model: DelegatedModelConfig | undefined; readonly fallbackChain: FallbackEntry[] | undefined },
): FallbackEntry[] | undefined {
  const { model, fallbackChain } = setting
  if (!model || (model.providerID === pick.providerID && model.modelID === pick.modelID)) return fallbackChain
  const { providerID, modelID, variant, reasoning, reasoningEffort, temperature, top_p, maxTokens, thinking } = model
  const level = reasoning ?? reasoningEffort
  return [
    {
      providers: [providerID],
      model: modelID,
      ...(variant !== undefined && { variant }),
      ...(level !== undefined && { reasoning: level }),
      ...(temperature !== undefined && { temperature }),
      ...(top_p !== undefined && { top_p }),
      ...(maxTokens !== undefined && { maxTokens }),
      ...(thinking !== undefined && { thinking }),
    },
    ...(fallbackChain ?? []),
  ]
}

export function describeModel(model: DelegatedModelConfig | undefined): string {
  if (!model) return "OpenCode's default model"
  return `${model.providerID}/${model.modelID}${model.variant ? ` ${model.variant}` : ""}`
}

/** A tool's result with the line that says why the picked model was passed over, and what the task got instead. */
export function withUnusedPickNote(result: string, pick: TaskModelPick | undefined, ranOn?: string): string {
  if (pick?.kind !== "unused") return result
  const what =
    pick.picked === undefined
      ? "The model picked for this subtask could not be read"
      : `The model picked for this subtask, ${pick.picked}, was not used`
  return `${result}\n\n${what}: ${pick.reason}${ranOn === undefined ? "" : `; using ${ranOn}`}.`
}
