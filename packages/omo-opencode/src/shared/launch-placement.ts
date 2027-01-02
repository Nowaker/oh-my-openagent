import { loadEngineModels } from "./engine-models"
import type { FallbackEntry } from "./model-requirements"
import {
  inheritProviderFallbackChain,
  inheritProviderModel,
  inheritsProvider,
  loanerTier,
  unlistedModelNote,
  type ModelRef,
} from "./provider-inheritance"

/**
 * Where a new child runs: its own model and fallbacks, on its parent's provider or tier (`./provider-inheritance`).
 * A model a person picked for the subtask stays on the provider they picked under a tier parent; its fallbacks, which
 * nobody picked, follow the parent.
 */
export async function placeLaunch<T extends ModelRef & { readonly picked?: true }>(input: {
  readonly client: unknown
  readonly parent: ModelRef | undefined
  readonly model: T | undefined
  readonly fallbackChain?: FallbackEntry[]
  /** The parent's session, for the log. */
  readonly sessionID: string
  readonly agent: string | undefined
}): Promise<{ readonly model: T | undefined; readonly fallbackChain: FallbackEntry[] | undefined; readonly note?: string; readonly followedFrom?: string }> {
  const { client, parent, model, fallbackChain, sessionID, agent } = input
  if (!inheritsProvider(parent)) return { model, fallbackChain }
  const context = { sessionID, agent, listed: await loadEngineModels(client) }
  const keepsPick = model?.picked === true && loanerTier(parent?.providerID) !== undefined
  const placed = keepsPick ? model : inheritProviderModel(parent, model, context)
  return {
    model: placed,
    fallbackChain: inheritProviderFallbackChain(parent, fallbackChain, context),
    // What takes a child that still waits for a slot off the tier again, should its parent leave it meanwhile.
    ...(model && placed !== model && loanerTier(placed?.providerID) !== undefined ? { followedFrom: model.providerID } : {}),
    note: keepsPick ? undefined : unlistedModelNote(parent, model, placed),
  }
}
