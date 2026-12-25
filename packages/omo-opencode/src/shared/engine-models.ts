import { findProviderModelMetadata, readProviderModelsCache } from "./connected-providers-cache"
import { log } from "./logger"
import { loanerTier, type ModelListed } from "./provider-inheritance"
import { isRecord } from "./record-type-guard"

/**
 * The models the RUNNING engine offers, as `<provider>/<model>`.
 *
 * The provider-models cache cannot answer this: every opencode process on the
 * machine rewrites that one file with its own list, so a tab started before a
 * provider gained models takes them out of it for all the others.
 */
let engineModels: ReadonlySet<string> | undefined

export function rememberEngineModels(models: ReadonlySet<string>): ModelListed {
  engineModels = models
  return (modelID, providerID) => models.has(`${providerID}/${modelID}`)
}

/** Asks the engine. While it does not answer, no model counts as listed under a loaner tier, and the cache answers for the rest. */
export async function loadEngineModels(client: {
  readonly config?: { readonly providers?: () => Promise<unknown> }
}): Promise<ModelListed> {
  try {
    const response = await client.config?.providers?.()
    const data = isRecord(response) && isRecord(response.data) ? response.data : undefined
    if (Array.isArray(data?.providers)) {
      return rememberEngineModels(new Set(data.providers.flatMap((provider: unknown) =>
        isRecord(provider) && typeof provider.id === "string" && isRecord(provider.models)
          ? Object.keys(provider.models).map((modelID) => `${provider.id}/${modelID}`)
          : [],
      )))
    }
    log("[engine-models] The engine did not list its models")
  } catch (error) {
    log("[engine-models] Could not read the engine's models", { error: String(error) })
  }
  return (modelID, providerID) =>
    loanerTier(providerID) === undefined && findProviderModelMetadata(providerID, modelID, readProviderModelsCache()) !== undefined
}

/** The last answer the engine gave this process, for callers that cannot wait; nothing is listed before the first one. */
export const listedByEngine: ModelListed = (modelID, providerID) => engineModels?.has(`${providerID}/${modelID}`) ?? false
