import { log } from "./logger"
import { normalizeSDKResponse } from "./normalize-sdk-response"
import { isRecord } from "./record-type-guard"

type ProviderList = {
  all?: Array<{ id?: string; models?: Record<string, { variants?: Record<string, unknown> }> }>
}

/**
 * The efforts OpenCode's own catalog offers for exactly this provider and model, tier providers included; undefined when
 * the catalog cannot be read. OpenCode sends nothing for an effort a model doesn't offer, but it keeps it in the message
 * and as the session's own.
 */
export async function readOfferedVariants(
  client: unknown,
  model: { readonly providerID: string; readonly modelID: string },
): Promise<readonly string[] | undefined> {
  const provider = isRecord(client) ? (client.provider as { list?: () => Promise<unknown> } | undefined) : undefined
  if (typeof provider?.list !== "function") return undefined
  try {
    const { all } = normalizeSDKResponse<ProviderList>(await provider.list(), {})
    if (!all) return undefined
    return Object.keys(all.find((entry) => entry.id === model.providerID)?.models?.[model.modelID]?.variants ?? {})
  } catch (error) {
    log("[offered-variants] Could not read the model catalog", { ...model, error: String(error) })
    return undefined
  }
}
