import type { ExecutorContext } from "./executor-types"
import type { OpencodeClient } from "./types"
import { loadEngineModels } from "../../shared/engine-models"
import { getAgentConfigKey } from "../../shared/agent-display-names"
import { log } from "../../shared/logger"
import type { FallbackEntry } from "../../shared/model-requirements"
import { parseModelString } from "../../shared/model-string-parser"
import {
  inheritProviderFallbackChain,
  isAccountRoute,
  isClaudeOnlyRoute,
  keptPlainNote,
  loanerTier,
  plainProvider,
  providerOnTier,
  replaceProviders,
  type ModelRef,
} from "../../shared/provider-inheritance"
import { isRecord } from "../../shared/record-type-guard"
import { runsOnPickedModel } from "./picked-model-record"

const CHILD_READ_TIMEOUT_MS = 5_000

type StoredModel = ModelRef & { readonly variant?: string }
type CurrentModel = StoredModel & { readonly picked?: true }
type PinConfig = Pick<ExecutorContext, "agentOverrides" | "userCategories" | "providerModels">

export interface ContinuationPlacement<T extends StoredModel> {
  /** The model to continue on; the one passed in when nothing moves. */
  readonly model: T | StoredModel | undefined
  /** Set when `model` is the child's stored one, whose variant replaces the caller's. */
  readonly stored?: StoredModel
  readonly moved: boolean
  /** The child's fallback chain, taken along to where the child goes. */
  readonly placeChain: (chain: FallbackEntry[] | undefined) => FallbackEntry[] | undefined
  /** For the parent: why the child is not where the parent is. */
  readonly note?: string
}

/**
 * Which loaner tier a continued child runs on: its parent's, both ways, unless
 * someone else put the child where it is.
 *
 * Someone else did when the tier of the session row's model differs from the
 * tier of the child's first message. The engine writes the row from the child's
 * launch and from a prompt or an unpause that names a model. It does not write it
 * from OMO's continuations and fallback retries, which name their route for one
 * turn (`../../shared/prompt-origin`), nor from OMO's notices. A child whose
 * configured pin names its tier stays as well. Only the tier part counts; the
 * model stays OMO's. A parent that moved to `anthropic-cybersec` or
 * `anthropic-restricted` has left the tier like any other: its child goes back to
 * plain, and never on to that provider.
 *
 * A child stored on cybersec, restricted or a pinned account is sent there, on
 * its stored model, wherever OMO last sent it or would send it by its config.
 *
 * A child on the model a person picked for its row stays where they picked it, whatever its parent runs on
 * (`./picked-model-record`); only its fallbacks follow the parent. Once it runs on another model, such as a fallback,
 * it follows like any other child.
 *
 * What this cannot see:
 * - someone who puts the child back on its first tier leaves no trace, and
 *   neither does an unpause that rewrites the child's first message;
 * - a prompt without a model of its own, such as a Vibeterm notice, runs on the
 *   row's model. So after a continuation moved the child, the next notice still
 *   runs one turn where the child was before: on a tier its parent has left, or
 *   on plain accounts, where it can park, although its parent is on a tier. The
 *   next continuation puts it right.
 */
export async function placeContinuation<T extends CurrentModel>(input: {
  readonly client: Pick<OpencodeClient, "session" | "config">
  readonly sessionID: string
  readonly parent: ModelRef | undefined
  /** What the child would continue on if nothing moved it: its last model as far as the caller knows it. */
  readonly current: T | undefined
  readonly agent: string | undefined
  readonly category: string | undefined
  readonly pins: PinConfig
}): Promise<ContinuationPlacement<T>> {
  const { client, sessionID, parent } = input
  const unchanged = { model: input.current, moved: false, placeChain: (chain: FallbackEntry[] | undefined) => chain }
  const row = await readStoredModel(client, sessionID)
  const stored = row === "unreadable" ? undefined : row
  if (stored && isAccountRoute(stored.providerID)) {
    const context = isClaudeOnlyRoute(stored.providerID)
      ? { sessionID, agent: input.agent, listed: await loadEngineModels(client) }
      : undefined
    const placeChain = (chain: FallbackEntry[] | undefined) =>
      context ? inheritProviderFallbackChain(stored, chain, context) : chain
    const { current } = input
    const sameModel = current?.providerID === stored.providerID && current.modelID === stored.modelID
    if (sameModel && (stored.variant === undefined || current.variant === stored.variant)) return { ...unchanged, placeChain }
    log("[loaner-tier] continued child sent on its stored route", { sessionID, from: current, to: stored })
    // The same model keeps the settings OMO has for it; another one brings none of them.
    return { model: sameModel ? { ...current, variant: stored.variant } : stored, stored, moved: true, placeChain }
  }
  if (!parent) return unchanged

  if (input.current && (input.current.picked || runsOnPickedModel(sessionID, input.current))) {
    if (loanerTier(parent.providerID) === undefined) return unchanged
    const context = { sessionID, agent: input.agent, listed: await loadEngineModels(client) }
    return { ...unchanged, placeChain: (chain) => inheritProviderFallbackChain(parent, chain, context) }
  }

  const parentTier = loanerTier(parent.providerID)
  const current = input.current ?? stored
  const family = current && plainProvider(current.providerID)
  if (!current || !family) return unchanged
  if (stored && plainProvider(stored.providerID) === undefined) return unchanged

  const currentTier = loanerTier(current.providerID)
  const stays = (what: string) => {
    if (currentTier === parentTier) return unchanged
    log("[loaner-tier] continued child stays where it is", { sessionID, provider: current.providerID, reason: what })
    return {
      ...unchanged,
      note: `This child stays on ${current.providerID} instead of following this session to ${providerOnTier(family, parentTier)}: ${what}, so it is unclear whether someone put it there on purpose.`,
    }
  }
  if (row === "unreadable") return stays("its session could not be read")

  let tier = parentTier
  if (stored && loanerTier(stored.providerID) !== parentTier) {
    const first = await readFirstModel(client, sessionID)
    if (!first) return stays("its first message could not be read")
    if (placeOf(first.providerID) !== placeOf(stored.providerID)) tier = loanerTier(stored.providerID)
    else if (loanerTier(first.providerID) && isPinnedTo(first.providerID, input)) tier = loanerTier(first.providerID)
  }

  const target = providerOnTier(family, tier)
  if (target === current.providerID) return unchanged
  const listed = await loadEngineModels(client)
  const providerID = tier === undefined || listed(current.modelID, target) ? target : family
  const note = providerID === target ? undefined : keptPlainNote({ ...current, providerID: family }, target)
  if (providerID === current.providerID) {
    log(`[loaner-tier] continued child kept on ${providerID}: model not listed under ${target}`, { sessionID, model: current.modelID })
    return { ...unchanged, note }
  }

  const move = { sessionID, from: current.providerID, to: providerID }
  if (currentTier !== undefined && loanerTier(providerID) === undefined) log("[loaner-tier] continued child moved off a loaner tier", move)
  else log("[loaner-tier] continued child moved", move)
  return {
    model: { ...current, providerID },
    moved: true,
    placeChain: (chain) => chain && replaceProviders(chain, (provider, model) => {
      const plain = plainProvider(provider)
      if (!plain || loanerTier(provider) !== currentTier) return provider
      const placed = providerOnTier(plain, loanerTier(providerID))
      return placed === plain || listed(model, placed) ? placed : plain
    }),
    note,
  }
}

/** Plain and tier providers compare by tier, whatever their family; any other provider is a place of its own. */
function placeOf(providerID: string): string {
  return plainProvider(providerID) === undefined ? providerID : (loanerTier(providerID) ?? "plain")
}

function isPinnedTo(providerID: string, input: { readonly agent?: string; readonly category?: string; readonly pins: PinConfig }): boolean {
  const { agentOverrides, userCategories, providerModels } = input.pins
  const agentKey = input.agent && getAgentConfigKey(input.agent)
  const agent = agentKey
    ? Object.entries(agentOverrides ?? {}).find(([key]) => key.toLowerCase() === agentKey.toLowerCase())?.[1]
    : undefined
  const categories = [input.category, agent?.category].flatMap((name) => (name && userCategories?.[name]) || [])
  const pinned: unknown[] = [agent, ...categories].flatMap((source) => (source ? [source.model, ...(source.models ?? [])] : []))
  for (const pins of [providerModels?.openai, providerModels?.anthropic]) {
    if (agentKey) pinned.push(pins?.agents?.[agentKey])
    if (input.category) pinned.push(pins?.categories?.[input.category])
  }
  return pinned.some((pin) => {
    const model = isRecord(pin) ? pin.model : pin
    return typeof model === "string" && parseModelString(model)?.providerID === providerID
  })
}

async function readStoredModel(
  client: Pick<OpencodeClient, "session">,
  sessionID: string,
): Promise<StoredModel | undefined | "unreadable"> {
  try {
    const response: unknown = await client.session.get({ path: { id: sessionID }, signal: AbortSignal.timeout(CHILD_READ_TIMEOUT_MS) })
    if (!isRecord(response) || !isRecord(response.data)) return "unreadable"
    const model = isRecord(response.data.model) ? response.data.model : undefined
    const modelID = model?.id ?? model?.modelID
    if (typeof model?.providerID !== "string" || typeof modelID !== "string") return undefined
    // "default" is kept: a prompt that names no variant gets the one configured for the agent.
    const variant = typeof model.variant === "string" ? model.variant : undefined
    return { providerID: model.providerID, modelID, ...(variant ? { variant } : {}) }
  } catch (error) {
    log("[loaner-tier] Could not read a continued child's session", { sessionID, error: String(error) })
    return "unreadable"
  }
}

/** The model of the child's first message. */
async function readFirstModel(
  client: Pick<OpencodeClient, "session">,
  sessionID: string,
): Promise<ModelRef | undefined> {
  try {
    const response = await client.session.messages({
      path: { id: sessionID },
      query: { order: "asc", limit: 1 },
      signal: AbortSignal.timeout(CHILD_READ_TIMEOUT_MS),
    })
    const message: unknown = isRecord(response) && Array.isArray(response.data) ? response.data[0] : undefined
    const info = isRecord(message) && isRecord(message.info) ? message.info : undefined
    const model = isRecord(info?.model) ? info.model : info
    return typeof model?.providerID === "string" && typeof model.modelID === "string"
      ? { providerID: model.providerID, modelID: model.modelID }
      : undefined
  } catch (error) {
    log("[loaner-tier] Could not read a continued child's history", { sessionID, error: String(error) })
    return undefined
  }
}

/** Takes the chain the model-fallback hook holds for the child along with it. */
export function placeSessionFallbackChain(
  accessor: ExecutorContext["modelFallbackControllerAccessor"],
  sessionID: string,
  placement: Pick<ContinuationPlacement<ModelRef>, "moved" | "placeChain">,
): void {
  if (!placement.moved) return
  const chain = accessor?.getSessionFallbackChain(sessionID)
  if (chain?.length) accessor?.setSessionFallbackChain(sessionID, placement.placeChain(chain))
}
