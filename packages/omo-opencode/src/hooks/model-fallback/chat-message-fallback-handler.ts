import { lowerReasoningForModel } from "../../shared/agent-variant"
import { log } from "../../shared/logger"
import { readOfferedVariants } from "../../shared/offered-variants"
import { getTaskToastManager } from "../../features/task-toast-manager"
import type { ChatMessageHandlerOutput, ChatMessageInput } from "../../plugin/chat-message"

export async function applyFallbackToChatMessage(params: {
  input: ChatMessageInput
  output: ChatMessageHandlerOutput
  fallback: { providerID: string; modelID: string; variant?: string; reasoning?: string }
  toast?: (input: {
    title: string
    message: string
    variant?: "info" | "success" | "warning" | "error"
    duration?: number
  }) => void | Promise<void>
  onApplied?: (input: {
    sessionID: string
    providerID: string
    modelID: string
    variant?: string
  }) => void | Promise<void>
  lastToastKey: Map<string, string>
  client?: unknown
}): Promise<void> {
  const { input, output, fallback, toast, onApplied, lastToastKey, client } = params
  const { sessionID } = input
  if (!sessionID) return

  const configured = fallback.variant ?? lowerReasoningForModel(fallback.reasoning, fallback).variant
  const offered = configured === undefined ? undefined : await readOfferedVariants(client, fallback)
  const variant = configured !== undefined && offered?.includes(configured) !== false ? configured : undefined
  output.message["model"] = {
    providerID: fallback.providerID,
    modelID: fallback.modelID,
    ...(variant !== undefined ? { variant } : {}),
  }

  if (toast) {
    const key = `${sessionID}:${fallback.providerID}/${fallback.modelID}:${variant ?? ""}`
    if (lastToastKey.get(sessionID) !== key) {
      lastToastKey.set(sessionID, key)
      const variantLabel = variant ? ` (${variant})` : ""
      await Promise.resolve(
        toast({
          title: "Model fallback",
          message: `Using ${fallback.providerID}/${fallback.modelID}${variantLabel}`,
          variant: "warning",
          duration: 5000,
        }),
      )
    }
  }

  if (onApplied) {
    await Promise.resolve(
      onApplied({
        sessionID,
        providerID: fallback.providerID,
        modelID: fallback.modelID,
        variant,
      }),
    )
  }

  const toastManager = getTaskToastManager()
  if (toastManager) {
    const variantLabel = variant ? ` (${variant})` : ""
    toastManager.updateTaskModelBySession(sessionID, {
      model: `${fallback.providerID}/${fallback.modelID}${variantLabel}`,
      type: "runtime-fallback",
    })
  }

  log("[model-fallback] Applied fallback model: " + JSON.stringify(fallback))
}
