import { isRecord } from "./record-type-guard"

export function getMessageModel(message: {
  readonly model?: unknown
}): { providerID: string; modelID: string } | undefined {
  if (!isRecord(message.model)) return undefined
  const { providerID, modelID } = message.model
  return typeof providerID === "string" && typeof modelID === "string" ? { providerID, modelID } : undefined
}

/** OpenCode takes a message's effort from `message.model.variant`; it never reads a `variant` on the message itself. */
export function getMessageVariant(message: { readonly model?: unknown }): string | undefined {
  const variant = isRecord(message.model) ? message.model["variant"] : undefined
  return typeof variant === "string" ? variant : undefined
}

export function setMessageVariant(message: { readonly model?: unknown }, variant: string): void {
  if (isRecord(message.model)) message.model["variant"] = variant
}
