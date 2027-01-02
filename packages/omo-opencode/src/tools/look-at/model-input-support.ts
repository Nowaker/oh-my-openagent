import { log } from "../../shared/logger"
import { normalizeSDKResponse } from "../../shared/normalize-sdk-response"
import { withReadDeadline } from "../delegate-task/parent-provider"
import type { OpencodeClient } from "../delegate-task/types"
import type { LookAtInputPart } from "./look-at-input-preparer"

type InputKind = "image" | "audio" | "video" | "pdf"
type EngineModel = { capabilities?: { input?: Partial<Record<InputKind, boolean>> }; variants?: Record<string, unknown> }
type EngineProviders = Array<{ id?: string; models?: Record<string, EngineModel> }>
type Model = { readonly providerID: string; readonly modelID: string }

/** The input a model needs for this file. OpenCode sends every other type to any model, as this one does. */
function inputKind(mime: string): InputKind | undefined {
  if (mime === "application/pdf") return "pdf"
  const type = mime.split("/", 1)[0]
  return type === "image" || type === "audio" || type === "video" ? type : undefined
}

function neededInput(parts: readonly LookAtInputPart[]): InputKind[] {
  return [...new Set(parts.flatMap((part) => (part.type === "file" ? (inputKind(part.mime) ?? []) : [])))]
}

async function readProviders(client: Pick<OpencodeClient, "config">, model: string): Promise<EngineProviders | undefined> {
  try {
    const answer = await withReadDeadline(async () => await client.config.providers?.())
    return normalizeSDKResponse<{ providers?: EngineProviders }>(answer, {}).providers
  } catch (error) {
    log("[look_at] Could not read what a model can read", { model, error: String(error) })
    return undefined
  }
}

function unreadable(name: string, model: EngineModel | undefined, needed: readonly InputKind[]): string | undefined {
  const input = model?.capabilities?.input
  const missing = input ? needed.filter((kind) => input[kind] !== true) : []
  return missing.length > 0 ? `${name} cannot read ${missing.join(" or ")} input` : undefined
}

/** Why this model cannot read these files, by what the engine says about it; undefined when it can. */
export async function whyModelCannotRead(
  client: Pick<OpencodeClient, "config">,
  model: Model,
  parts: readonly LookAtInputPart[],
): Promise<string | undefined> {
  const needed = neededInput(parts)
  if (needed.length === 0) return undefined

  const name = `${model.providerID}/${model.modelID}`
  const providers = await readProviders(client, name)
  const found = providers?.find(({ id }) => id === model.providerID)?.models?.[model.modelID]
  if (!found?.capabilities?.input) return `what ${name} can read could not be found out`
  return unreadable(name, found, needed)
}

/**
 * Why a model that a call or a setting names cannot look at these files: this machine does not offer it, or it cannot
 * read them. Undefined when it can, and when the engine does not say: then the model's own answer or error tells.
 */
export async function whyModelCannotLook(
  client: Pick<OpencodeClient, "config">,
  model: Model,
  parts: readonly LookAtInputPart[],
  effort?: string,
): Promise<string | undefined> {
  const name = `${model.providerID}/${model.modelID}`
  const providers = await readProviders(client, name)
  if (!providers?.length) return undefined
  const found = providers.find(({ id }) => id === model.providerID)?.models?.[model.modelID]
  if (!found) return `${name} is not available on this machine`
  const variants = Object.keys(found.variants ?? {})
  if (effort && effort !== "default" && !variants.includes(effort)) {
    return `${name} has no variant "${effort}"${variants.length > 0 ? `; it has ${variants.join(", ")}` : ""}`
  }
  return unreadable(name, found, neededInput(parts))
}
