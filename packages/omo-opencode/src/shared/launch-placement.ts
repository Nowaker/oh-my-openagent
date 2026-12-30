import { loadEngineModels } from "./engine-models"
import type { FallbackEntry } from "./model-requirements"
import {
  inheritProviderFallbackChain,
  inheritProviderModel,
  inheritsProvider,
  unlistedModelNote,
  type ModelRef,
} from "./provider-inheritance"

/** Where a new child runs: its own model and fallbacks, on its parent's provider or tier (`./provider-inheritance`). */
export async function placeLaunch<T extends ModelRef>(input: {
  readonly client: unknown
  readonly parent: ModelRef | undefined
  readonly model: T | undefined
  readonly fallbackChain?: FallbackEntry[]
  /** The parent's session, for the log. */
  readonly sessionID: string
  readonly agent: string | undefined
}): Promise<{ readonly model: T | undefined; readonly fallbackChain: FallbackEntry[] | undefined; readonly note?: string }> {
  const { client, parent, model, fallbackChain, sessionID, agent } = input
  if (!inheritsProvider(parent)) return { model, fallbackChain }
  const context = { sessionID, agent, listed: await loadEngineModels(client) }
  const placed = inheritProviderModel(parent, model, context)
  return {
    model: placed,
    fallbackChain: inheritProviderFallbackChain(parent, fallbackChain, context),
    note: unlistedModelNote(parent, model, placed),
  }
}
