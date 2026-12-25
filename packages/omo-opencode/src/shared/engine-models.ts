import { findProviderModelMetadata, readProviderModelsCache } from "./connected-providers-cache"
import { readEngineCatalog, type EngineCatalog } from "./engine-catalog"
import { inheritsProvider, loanerTier, type ModelListed } from "./provider-inheritance"

let lastCatalog: EngineCatalog | undefined

const listedIn = (catalog: EngineCatalog): ModelListed => (modelID, providerID) => catalog.get(providerID)?.has(modelID) ?? false

/** Asks the engine. While it does not answer, no model counts as listed under a loaner tier, and the cache answers for the rest. */
export async function loadEngineModels(client: unknown): Promise<ModelListed> {
  const catalog = await readEngineCatalog(client)
  if (catalog) {
    lastCatalog = catalog
    return listedIn(catalog)
  }
  return (modelID, providerID) =>
    loanerTier(providerID) === undefined && findProviderModelMetadata(providerID, modelID, readProviderModelsCache()) !== undefined
}

/** The last answer this process got, for callers that cannot wait; undefined before the first one. */
export function engineLists(modelID: string, providerID: string): boolean | undefined {
  return lastCatalog && listedIn(lastCatalog)(modelID, providerID)
}

/** The same for a rule that needs a yes or no: nothing is listed before the first answer. */
export const listedByEngine: ModelListed = (modelID, providerID) => engineLists(modelID, providerID) ?? false

/** Whether children only get to this provider by following their parent, so that the engine's list decides, not the cache. */
export const isInheritedRoute = (providerID: string): boolean => inheritsProvider({ providerID })
