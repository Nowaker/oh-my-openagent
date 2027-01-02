import type { PluginInput } from "@opencode-ai/plugin"
import type { ToolContext } from "@opencode-ai/plugin/tool"
import type { LookAtConfig } from "../../config/schema/look-at"
import { MODEL_PROVIDERS, type ModelProvider, type ProviderModelsConfig } from "../../config/schema/provider-models"
import { parseModelString } from "../../shared/model-string-parser"
import { isClaudeProvider, plainProvider } from "../../shared/provider-inheritance"
import { parseProviderArgument, type PinnedModel, resolveProviderModelPin } from "../../shared/provider-model-pin"
import { readParentProvider } from "../delegate-task/parent-provider"
import {
  passOverPick,
  resolveTaskModelPick,
  type TaskModelPick,
  type TaskModelTarget,
  withUnusedPickNote,
} from "../delegate-task/task-model-default"
import { MULTIMODAL_LOOKER_AGENT } from "./constants"
import type { LookAtInputPart } from "./look-at-input-preparer"
import { defaultModelsIn } from "./look-at-project"
import { whyModelCannotLook, whyModelCannotRead } from "./model-input-support"
import { placeLooker } from "./look-at-session-runner"
import type { LookAtArgs } from "./types"

/** A model that looks because a call or a setting named it, and that no other model stands in for. */
export type NamedLooker = {
  /** What named it: the provider, or that of the exact model. */
  readonly provider: string
  readonly model: PinnedModel
  /** The call's `models` named it, so its caller is told when another model answered. */
  readonly listed?: true
  /**
   * `model` already names the provider it runs on: as the call wrote it, or for a provider's own model where the
   * caller's route puts it.
   */
  readonly placed?: true
  /** The call wrote exactly this model and provider, so it also stays there while it waits for its turn. */
  readonly exact?: true
  /** The plain provider it has without the caller's tier, for a look that waits while the caller leaves that tier. */
  readonly followedFrom?: string
  /** What the caller is told about that place. */
  readonly note?: string
  /** The effort an exact entry asks for, which the model has to offer. One in a pin is the settings' matter. */
  readonly effort?: string
}

export type Lookers =
  | { readonly error: string }
  | {
      /** None: multimodal-looker's own model looks. */
      readonly named: readonly NamedLooker[]
      /** Entries of `models` that cannot be asked, each with its reason. */
      readonly missing?: readonly string[]
      readonly picked?: PinnedModel
      /** What the result says below the report, about models that were not used. */
      readonly withNote: (result: string) => string
    }

export type LookAtSettings = { readonly provider_models?: ProviderModelsConfig; readonly look_at?: LookAtConfig }

type Request = {
  readonly ctx: PluginInput
  readonly toolContext: ToolContext
  readonly settings: LookAtSettings
  readonly inputParts: readonly LookAtInputPart[]
}

const PICK_TARGET: TaskModelTarget = { kind: "agent", name: MULTIMODAL_LOOKER_AGENT }
const OWN_SETTING = `${MULTIMODAL_LOOKER_AGENT}'s own setting`
const AS_IT_IS = (result: string): string => result

const pinOf = ({ provider_models }: LookAtSettings, provider: ModelProvider) =>
  resolveProviderModelPin(provider_models, provider, "agents", MULTIMODAL_LOOKER_AGENT)

const isModelProvider = (name: string | undefined): name is ModelProvider => MODEL_PROVIDERS.some((provider) => provider === name)

/** Who looks at the files of this call. */
export async function resolveLookers(args: Pick<LookAtArgs, "provider" | "models">, request: Request): Promise<Lookers> {
  const provider = parseProviderArgument(args.provider)
  if (args.models !== undefined) {
    if (provider) return { error: "pass either 'models' or 'provider', not both." }
    return listedLookers(args.models, request)
  }
  if (provider) {
    const pin = pinOf(request.settings, provider)
    return "error" in pin ? pin : { named: [{ provider, model: pin.model }], withNote: AS_IT_IS }
  }
  const pick = await usablePick(request)
  if (pick?.kind === "used") return { named: [], picked: pick.model, withNote: AS_IT_IS }
  const lookers = await defaultLookers(request)
  const ranOn = lookers.named.length > 0 ? undefined : OWN_SETTING
  return { named: lookers.named, withNote: (result) => withUnusedPickNote(withNotes(result, lookers.notes), pick, ranOn) }
}

async function listedLookers(models: readonly string[], request: Request): Promise<Lookers> {
  if (models.length === 0) return { error: "'models' is empty. Name at least one provider or provider/model, or leave it out." }
  const resolved = await Promise.all(
    models.map(async (entry) => {
      const named = namedLooker(entry, request.settings)
      const problem = "error" in named ? named.error : await whyModelCannotLook(request.ctx.client, named.model, request.inputParts, named.effort)
      if ("error" in named || problem !== undefined) return { problem: `"${entry}": ${problem}` }
      return { named: named.placed ? named : { ...named, ...(await placeLooker(request.ctx, request.toolContext, named)), placed: true as const } }
    }),
  )
  const problems = resolved.flatMap(({ problem }) => problem ?? [])
  const reasons = problems.map((problem) => `- ${problem}`).join("\n")
  const named = withoutRepeats(resolved.flatMap(({ named }) => named ?? []))
  if (named.length === 0) return { error: `none of the 'models' can be asked:\n${reasons}` }
  return { named, missing: problems, withNote: (result) => (reasons ? `${result}\n\nNot asked:\n${reasons}` : result) }
}

function namedLooker(entry: string, settings: LookAtSettings): NamedLooker | { readonly error: string } {
  const name = entry.trim()
  if (isModelProvider(name)) {
    const pin = pinOf(settings, name)
    return "error" in pin ? pin : { provider: name, model: pin.model, listed: true }
  }
  const model = parseModelString(name)
  if (!model) return { error: `neither a provider (${MODEL_PROVIDERS.join(", ")}) nor an exact provider/model.` }
  // OpenCode gives a prompt without a variant its agent's own, so the model's default is asked for by name.
  return { provider: model.providerID, model: { ...model, variant: model.variant ?? "default" }, listed: true, placed: true, exact: true, effort: model.variant }
}

/** Each model once, by where it runs; an exact entry, which never has a note about its place, goes first. */
function withoutRepeats(lookers: readonly NamedLooker[]): NamedLooker[] {
  const key = ({ model }: NamedLooker) => `${model.providerID}/${model.modelID} ${model.variant ?? ""}`
  return [...Map.groupBy(lookers, key).values()].flatMap((same) => same.find(({ note }) => note === undefined) ?? same[0] ?? [])
}

/** The model a person picked for multimodal-looker in this session. */
async function usablePick({ ctx, toolContext, inputParts }: Request): Promise<TaskModelPick | undefined> {
  const pick = await resolveTaskModelPick(toolContext, PICK_TARGET, ctx.client)
  if (pick?.kind !== "used") return pick
  const reason = await whyModelCannotRead(ctx.client, pick.model, inputParts)
  return reason ? passOverPick(PICK_TARGET, reason, pick.picked) : pick
}

/** Who looks when neither the call nor a person names a model: `look_at.default_models`, or the project's own row. */
async function defaultLookers(request: Request): Promise<{ readonly named: readonly NamedLooker[]; readonly notes: readonly string[] }> {
  const { ctx, toolContext, settings, inputParts } = request
  const setting = defaultModelsIn(settings.look_at, toolContext.directory)
  if (setting === "configured") return { named: [], notes: [] }

  const caller = setting === "caller_provider" ? await readParentProvider(toolContext, ctx.client) : undefined
  const family = isClaudeProvider(caller) ? "anthropic" : caller && plainProvider(caller)
  const providers = setting === "both_providers" ? MODEL_PROVIDERS : isModelProvider(family) ? [family] : []
  const asked = await Promise.all(
    providers.map(async (provider) => {
      const pin = pinOf(settings, provider)
      if ("error" in pin) return { note: pin.error }
      const problem = await whyModelCannotLook(ctx.client, pin.model, inputParts)
      return problem === undefined ? { looker: { provider, model: pin.model } } : { note: `${problem}.` }
    }),
  )
  const named = asked.flatMap(({ looker }) => looker ?? [])
  const reasons = asked.flatMap(({ note }) => note ?? [])
  if (providers.length === 0) reasons.push(`this session runs on ${caller ?? "a provider that could not be read"}, which has no pins of its own.`)
  const ranOn = named.length > 0 ? "the other provider looked alone" : `used ${OWN_SETTING}`
  return { named, notes: reasons.map((reason) => `look_at's default here is ${setting}, but ${ranOn}: ${reason}`) }
}

function withNotes(result: string, notes: readonly string[]): string {
  return [result, ...notes].join("\n\n")
}
