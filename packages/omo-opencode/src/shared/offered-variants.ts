import { readEngineCatalog } from "./engine-catalog"

/**
 * The efforts OpenCode's own catalog offers for exactly this provider and model, tier providers included; undefined when
 * the catalog cannot be read. OpenCode sends nothing for an effort a model doesn't offer, but it keeps it in the message
 * and as the session's own.
 */
export async function readOfferedVariants(
  client: unknown,
  model: { readonly providerID: string; readonly modelID: string },
): Promise<readonly string[] | undefined> {
  const catalog = await readEngineCatalog(client)
  return catalog && (catalog.get(model.providerID)?.get(model.modelID) ?? [])
}
