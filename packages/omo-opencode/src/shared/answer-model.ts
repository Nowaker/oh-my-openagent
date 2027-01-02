import { isRecord } from "./record-type-guard"

/** The model that wrote an answer, as `provider/model variant`, by the answer's own record; undefined when it names none. */
export function answerModel(info: unknown): string | undefined {
  if (!isRecord(info) || typeof info.providerID !== "string" || typeof info.modelID !== "string") return undefined
  return modelName({ providerID: info.providerID, modelID: info.modelID, variant: info.variant })
}

/** A model as `provider/model variant`; its own default effort goes without saying. */
export function modelName({ providerID, modelID, variant }: { readonly providerID: string; readonly modelID: string; readonly variant?: unknown }): string {
  return `${providerID}/${modelID}${typeof variant === "string" && variant && variant !== "default" ? ` ${variant}` : ""}`
}

/** Whether two models named as `provider/model variant` are the same one, at whatever effort. */
export function isSameModel(left: string, right: string): boolean {
  return left.split(" ", 1)[0] === right.split(" ", 1)[0]
}
