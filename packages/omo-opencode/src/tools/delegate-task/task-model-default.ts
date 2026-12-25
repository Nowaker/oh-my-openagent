import type { ToolDefinition } from "@opencode-ai/plugin"
import { getAgentConfigKey } from "../../shared/agent-display-names"
import { isCybersecModel } from "../../shared/cybersec-inheritance"
import { readEngineCatalog } from "../../shared/engine-catalog"
import { log } from "../../shared/logger"
import type { FallbackEntry } from "../../shared/model-requirements"
import { type CallingTurn, readParentProvider, withReadDeadline } from "./parent-provider"
import type { DelegatedModelConfig, OpencodeClient } from "./types"

/** What a person picks a model for: a category, or an agent by its config key. */
export type TaskModelTarget = { readonly kind: "category" | "agent"; readonly name: string }

/** The engine's lookup of the models picked for this session's subtasks. The published SDK does not have it yet. */
export type TaskModelDefault = {
  readonly version: 2
  /** `variant: null` is the model's own default; undefined means that nothing is picked. */
  resolve(target: TaskModelTarget): Promise<{ readonly model: string; readonly variant: string | null } | undefined>
}

type UnusedPick = { readonly kind: "unused"; readonly picked?: string; readonly reason: string }

export type TaskModelPick =
  | { readonly kind: "used"; readonly picked: string; readonly model: DelegatedModelConfig }
  /** Something is picked, or may be, and the task cannot run on it. */
  | UnusedPick

/** The context of a tool call, with the lookup when the engine offers one. */
export type TaskModelPickCall = CallingTurn & { readonly taskModelDefault?: TaskModelDefault }

/** The agents a session is run by, and the one behind every category: nobody picks a subtask model for them. */
const AGENTS_WITHOUT_PICK: ReadonlySet<string> = new Set([
  "sisyphus",
  "hephaestus",
  "prometheus",
  "atlas",
  "sisyphus-junior",
])

/** `agent` is a config key; a name given in the settings is resolved to it first. */
export function canPickModelFor(agent: string): boolean {
  return !AGENTS_WITHOUT_PICK.has(getAgentConfigKey(agent))
}

/** Tells the engine to offer its lookup to this tool. */
export function acceptsTaskModelPicks<T extends ToolDefinition>(definition: T): T & { readonly taskModelDefault: 2 } {
  return { ...definition, taskModelDefault: 2 }
}

export function passOverPick(target: TaskModelTarget, reason: string, picked?: string): UnusedPick {
  log("[task] The picked subtask model was not used", { ...target, picked, reason })
  return { kind: "unused", ...(picked === undefined ? {} : { picked }), reason }
}

/**
 * The model picked for this target; undefined when there is none, the engine offers no lookup, or the caller runs on a
 * cybersec or restricted route, which its subtasks keep.
 */
export async function resolveTaskModelPick(
  call: TaskModelPickCall | undefined,
  target: TaskModelTarget,
  client: OpencodeClient,
): Promise<TaskModelPick | undefined> {
  const lookup = call?.taskModelDefault
  if (!call || lookup?.version !== 2 || (target.kind === "agent" && !canPickModelFor(target.name))) return undefined

  const answer = await withReadDeadline(() => lookup.resolve(target)).then(
    (pick) => pick && { pick },
    (error: unknown) => ({ failure: error instanceof Error ? error.message : String(error) }),
  )
  if (!answer) return undefined

  const parentProvider = await readParentProvider(call, client)
  if (isCybersecModel({ providerID: parentProvider })) return undefined
  if ("failure" in answer) return passOverPick(target, answer.failure)

  const { model, variant } = answer.pick
  const picked = variant === null ? model : `${model} ${variant}`
  const unused = (reason: string) => passOverPick(target, reason, picked)
  if (parentProvider === undefined) return unused("the provider this session runs on could not be read")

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
  return { kind: "used", picked, model: { providerID, modelID, variant: variant ?? "default", picked: true } }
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
