import { log } from "../../shared/logger"
import { normalizeSDKResponse } from "../../shared/normalize-sdk-response"
import { withReadDeadline } from "../delegate-task/parent-provider"
import type { OpencodeClient } from "../delegate-task/types"
import type { LookAtInputPart } from "./look-at-input-preparer"

type InputKind = "image" | "audio" | "video" | "pdf"
type ProvidersAnswer = {
  providers?: Array<{
    id?: string
    models?: Record<string, { capabilities?: { input?: Partial<Record<InputKind, boolean>> } }>
  }>
}

/** The input a model needs for this file. OpenCode sends every other type to any model, as this one does. */
function inputKind(mime: string): InputKind | undefined {
  if (mime === "application/pdf") return "pdf"
  const type = mime.split("/", 1)[0]
  return type === "image" || type === "audio" || type === "video" ? type : undefined
}

/** Why this model cannot read these files, by what the engine says about it; undefined when it can. */
export async function whyModelCannotRead(
  client: Pick<OpencodeClient, "config">,
  model: { readonly providerID: string; readonly modelID: string },
  parts: readonly LookAtInputPart[],
): Promise<string | undefined> {
  const needed = new Set(parts.flatMap((part) => (part.type === "file" ? (inputKind(part.mime) ?? []) : [])))
  if (needed.size === 0) return undefined

  const name = `${model.providerID}/${model.modelID}`
  let answer: unknown
  try {
    answer = await withReadDeadline(async () => await client.config.providers?.())
  } catch (error) {
    log("[look_at] Could not read what a model can read", { model: name, error: String(error) })
  }
  const { providers } = normalizeSDKResponse<ProvidersAnswer>(answer, {})
  const input = providers?.find(({ id }) => id === model.providerID)?.models?.[model.modelID]?.capabilities?.input
  if (!input) return `what ${name} can read could not be found out`
  const missing = [...needed].filter((kind) => input[kind] !== true)
  return missing.length > 0 ? `${name} cannot read ${missing.join(" or ")} input` : undefined
}
