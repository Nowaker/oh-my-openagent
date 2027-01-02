import { loadEngineModels } from "../../shared/engine-models"
import { type ModelListed, inheritProviderFallbackChain, inheritProviderModel, loanerTier, type ModelRef } from "../../shared/provider-inheritance"
import { getCurrentModel } from "../../shared/session-model-state"
import type { LaunchInput } from "./types"

type ParentOf = Pick<LaunchInput, "parentSessionId" | "parentModel">

/** What the parent runs on now, when that is another provider than the one its child was placed under; undefined otherwise. */
export function movedParent(input: ParentOf): ModelRef | undefined {
  const parent = getCurrentModel(input.parentSessionId)
  return parent && parent.providerID !== input.parentModel?.providerID ? parent : undefined
}

/**
 * The launch of a child that waited for a slot, placed as if it were made now: its parent may have changed tier since.
 * Only a model that followed the parent onto a tier (`followedFrom`) is taken off it again. One a person picked, one
 * the call names exactly (`keepModel`), one whose configuration names a tier, and one on cybersec or restricted accounts stay.
 */
export async function placeWaitingChild(client: unknown, input: LaunchInput): Promise<LaunchInput> {
  const parent = movedParent(input)
  if (!parent) return input
  const { model, followedFrom, fallbackChain } = input
  const engineLists = await loadEngineModels(client)
  // Where it was placed before counts as listed, so an engine that is slow to answer takes no child off a tier its parent is still on.
  const listed: ModelListed = (modelID, providerID) =>
    (modelID === model?.modelID && providerID === model.providerID) || engineLists(modelID, providerID)
  const context = { sessionID: input.parentSessionId, agent: input.agent, listed }
  const own = model && followedFrom ? { ...model, providerID: followedFrom } : model
  const placed = model?.picked || input.keepModel ? model : inheritProviderModel(parent, own, context)
  return {
    ...input,
    parentModel: parent,
    model: placed,
    followedFrom: own && placed !== own && loanerTier(placed?.providerID) ? own.providerID : undefined,
    fallbackChain: inheritProviderFallbackChain(parent, fallbackChain, context),
  }
}
