import { log } from "./logger"
import { normalizeSDKResponse } from "./normalize-sdk-response"
import { isRecord } from "./record-type-guard"

type Catalog = Array<{ id?: string; models?: Record<string, { variants?: Record<string, unknown> }> }>

/** A prompt waits for the catalog, so not for long. */
const READ_DEADLINE_MS = 2_000
const KEEP_MS = 60_000

const catalogs = new WeakMap<object, { readonly read: Promise<Catalog | undefined>; readonly until: number }>()

async function fetchCatalog(client: Record<string, unknown>): Promise<Catalog | undefined> {
  const provider = client.provider as { list?: () => Promise<unknown> } | undefined
  if (typeof provider?.list !== "function") return undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  try {
    const late = new Promise<never>((_, reject) => {
      deadline = setTimeout(() => reject(new Error(`no answer in ${READ_DEADLINE_MS} ms`)), READ_DEADLINE_MS)
    })
    return normalizeSDKResponse<{ all?: Catalog }>(await Promise.race([provider.list(), late]), {}).all
  } catch (error) {
    log("[offered-variants] Could not read the model catalog", { error: String(error) })
    return undefined
  } finally {
    clearTimeout(deadline)
  }
}

/** One read for callers that come together, kept for a minute unless it failed. */
function readCatalog(client: Record<string, unknown>): Promise<Catalog | undefined> {
  const kept = catalogs.get(client)
  if (kept && Date.now() < kept.until) return kept.read
  const read = fetchCatalog(client).then((catalog) => {
    if (!catalog) catalogs.delete(client)
    return catalog
  })
  catalogs.set(client, { read, until: Date.now() + KEEP_MS })
  return read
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
  const catalog = isRecord(client) ? await readCatalog(client) : undefined
  return (
    catalog && Object.keys(catalog.find(({ id }) => id === model.providerID)?.models?.[model.modelID]?.variants ?? {})
  )
}
