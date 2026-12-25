import { log } from "./logger"
import { normalizeSDKResponse } from "./normalize-sdk-response"
import { isRecord } from "./record-type-guard"

type ProvidersAnswer = {
  providers?: Array<{ id?: string; models?: Record<string, { variants?: Record<string, unknown> }> }>
}

/** Provider ID -> model ID -> the names of the variants it offers. */
export type EngineCatalog = ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>

/** A prompt may wait for the catalog, so not for long. */
const READ_DEADLINE_MS = 2_000
const KEEP_MS = 60_000

type Kept = { readonly read: Promise<EngineCatalog | undefined>; readonly until: number }
const catalogs = new WeakMap<object, Kept>()

/**
 * Takes an answer of `config.providers()` that the caller already has, and keeps it for a minute like one read here;
 * undefined, and nothing kept, when it lists no providers.
 */
export function keepEngineCatalog(client: object, response: unknown): EngineCatalog | undefined {
  const { providers } = normalizeSDKResponse<ProvidersAnswer>(response, {})
  if (!providers?.length) return undefined
  const catalog = new Map(
    providers.flatMap(({ id, models }) =>
      id === undefined
        ? []
        : [
            [
              id,
              new Map(
                Object.entries(models ?? {}).map(([model, { variants }]) => [model, Object.keys(variants ?? {})]),
              ),
            ],
          ],
    ),
  )
  catalogs.set(client, { read: Promise.resolve(catalog), until: Date.now() + KEEP_MS })
  return catalog
}

async function fetchCatalog(client: Record<string, unknown>): Promise<EngineCatalog | undefined> {
  const config = client.config as { providers?: () => Promise<unknown> } | undefined
  if (typeof config?.providers !== "function") return undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  try {
    const late = new Promise<never>((_, reject) => {
      deadline = setTimeout(() => reject(new Error(`no answer in ${READ_DEADLINE_MS} ms`)), READ_DEADLINE_MS)
    })
    // An answer that comes after the deadline is kept all the same, for the callers after it.
    return await Promise.race([config.providers().then((answer) => keepEngineCatalog(client, answer)), late])
  } catch (error) {
    log("[engine-catalog] Could not read the model catalog", { error: String(error) })
    return undefined
  } finally {
    clearTimeout(deadline)
  }
}

/**
 * The providers and models this OpenCode process can use, tier providers included; undefined when they cannot be read
 * within two seconds. One read serves callers that come together and is kept for a minute per client, unless it failed
 * or took too long: the next caller then reads anew.
 */
export async function readEngineCatalog(client: unknown): Promise<EngineCatalog | undefined> {
  if (!isRecord(client)) return undefined
  const known = catalogs.get(client)
  if (known && Date.now() < known.until) return known.read
  const reading: Kept = {
    read: fetchCatalog(client).then((catalog) => {
      if (!catalog && catalogs.get(client) === reading) catalogs.delete(client)
      return catalog
    }),
    until: Date.now() + KEEP_MS,
  }
  catalogs.set(client, reading)
  return reading.read
}
