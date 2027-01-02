import type { PluginInput } from "@opencode-ai/plugin"
import { log } from "../../shared/logger"
import { findNearestMessageWithFields } from "../../features/hook-message-injector"
import { getMessageDir } from "./message-storage-directory"
import { withTimeout } from "./with-timeout"
import {
  createInternalAgentContinuationTextPart,
  isAmbiguousPostDispatchPromptFailure,
  isRecord,
  normalizeSDKResponse,
  resolveInheritedPromptTools,
} from "../../shared"
import { resolveRegisteredAgentName } from "../../features/claude-code-session-state"
import { normalizeAgentForPromptKey, stripAgentListSortPrefix } from "../../shared/agent-display-names"
import { dispatchInternalPrompt } from "../shared/prompt-async-gate"
import { personStoppedSession } from "../shared/last-turn-messages"

type MessageInfo = {
  agent?: string
  model?: { providerID: string; modelID: string; variant?: string }
  modelID?: string
  providerID?: string
  variant?: string
  tools?: Record<string, boolean | "allow" | "deny" | "ask">
}

export type ContinuationDeferralReason = "active" | "reserved" | "history-unknown" | "stopped"

export type ContinuationPromptResult =
  | { status: "dispatched" }
  | { status: "deferred"; reason: ContinuationDeferralReason }
  | { status: "rejected"; error: Error }

function extractPromptAsyncError(response: unknown): unknown | undefined {
  if (!isRecord(response) || !Object.hasOwn(response, "error")) {
    return undefined
  }

  return response.error ?? "Unknown promptAsync error"
}

function describePromptAsyncError(error: unknown): string {
  if (error instanceof Error) {
    return error.message
  }

  if (typeof error === "string") {
    return error
  }

  if (isRecord(error)) {
    const message = error.message
    if (typeof message === "string") {
      return message
    }
  }

  try {
    return JSON.stringify(error)
  } catch (jsonError) {
    if (!(jsonError instanceof Error)) {
      throw jsonError
    }
    return String(error)
  }
}

function createPromptAsyncError(prefix: string, error: unknown): Error {
  return new Error(`${prefix}: ${describePromptAsyncError(error)}`)
}

function normalizeInheritedAgentForPrompt(agent: string | undefined): string | undefined {
  const resolvedAgent = resolveRegisteredAgentName(agent) ?? normalizeAgentForPromptKey(agent)
  if (typeof resolvedAgent !== "string") return undefined
  const cleanAgent = stripAgentListSortPrefix(resolvedAgent).trim()
  return cleanAgent || undefined
}

export async function injectContinuationPrompt(
  ctx: PluginInput,
  options: {
    sessionID: string
    prompt: string
    directory: string
    apiTimeoutMs: number
    inheritFromSessionID?: string
    idleSettleMs?: number
    shouldDispatch?: () => boolean
  },
): Promise<ContinuationPromptResult> {
  let agent: string | undefined
  let model: { providerID: string; modelID: string; variant?: string } | undefined
  let tools: Record<string, boolean | "allow" | "deny" | "ask"> | undefined
  const sourceSessionID = options.inheritFromSessionID ?? options.sessionID

  try {
    const messagesResp = await withTimeout(
      ctx.client.session.messages({
        path: { id: sourceSessionID },
      }),
      options.apiTimeoutMs,
    )
    const messages = normalizeSDKResponse(messagesResp, [] as Array<{ info?: MessageInfo }>)
    for (let i = messages.length - 1; i >= 0; i--) {
      const info = messages[i]?.info
      if (info?.agent || info?.model || (info?.modelID && info?.providerID)) {
        agent = info.agent
        model =
          info.model ??
          (info.providerID && info.modelID
            ? {
                providerID: info.providerID,
                modelID: info.modelID,
                ...(info.variant ? { variant: info.variant } : {}),
              }
            : undefined)
        tools = info.tools
        break
      }
    }
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error
    }
    const messageDir = getMessageDir(sourceSessionID)
    const currentMessage = messageDir ? findNearestMessageWithFields(messageDir) : null
    agent = currentMessage?.agent
    model =
      currentMessage?.model?.providerID && currentMessage?.model?.modelID
        ? {
            providerID: currentMessage.model.providerID,
            modelID: currentMessage.model.modelID,
            ...(currentMessage.model.variant ? { variant: currentMessage.model.variant } : {}),
          }
        : undefined
    tools = currentMessage?.tools
  }

  const inheritedTools = resolveInheritedPromptTools(sourceSessionID, tools)
  const cleanAgent = normalizeInheritedAgentForPrompt(agent)

  const launchModel = model ? { providerID: model.providerID, modelID: model.modelID } : undefined
  const launchVariant = model?.variant

  let stopped = false
  let response: unknown
  try {
    const promptResult = await dispatchInternalPrompt({
      mode: "async",
      client: ctx.client,
      sessionID: options.sessionID,
      source: "ralph-loop",
      settleMs: options.idleSettleMs,
      queueBehavior: "defer",
      // A reset iteration's session was just created: it has no turn of its own a prompt could cut into.
      ...(options.inheritFromSessionID !== undefined && { checkToolState: false }),
      shouldDispatch: async () => {
        if (options.shouldDispatch?.() === false) return false
        // A reset iteration's new session says nothing about a Stop, the one before it does.
        stopped = await personStoppedSession(ctx, sourceSessionID)
        return !stopped
      },
      input: {
        path: { id: options.sessionID },
        body: {
          ...(cleanAgent !== undefined ? { agent: cleanAgent } : {}),
          ...(launchModel ? { model: launchModel } : {}),
          ...(launchVariant ? { variant: launchVariant } : {}),
          ...(inheritedTools ? { tools: inheritedTools } : {}),
          parts: [createInternalAgentContinuationTextPart(options.prompt, "ralph-loop")],
        },
        query: { directory: options.directory },
      },
    })
    if (promptResult.status === "failed") {
      if (isAmbiguousPostDispatchPromptFailure(promptResult)) {
        return { status: "dispatched" }
      }
      throw promptResult.error
    }
    if (promptResult.status === "queued") {
      return { status: "deferred", reason: "reserved" }
    }
    if (promptResult.status === "cancelled") {
      return { status: "deferred", reason: stopped ? "stopped" : "active" }
    }
    if (promptResult.status === "active" || promptResult.status === "reserved" || promptResult.status === "history-unknown") {
      return { status: "deferred", reason: promptResult.status }
    }
    if (promptResult.status !== "dispatched") {
      return {
        status: "rejected",
        error: createPromptAsyncError(`promptAsync skipped: ${promptResult.status}`, promptResult),
      }
    }
    response = promptResult.response
  } catch (error) {
    const promptError = error instanceof Error ? error : createPromptAsyncError("promptAsync rejected", error)
    log("[ralph-loop] continuation prompt rejected", {
      sessionID: options.sessionID,
      error: String(promptError),
    })
    return { status: "rejected", error: promptError }
  }
  const promptError = extractPromptAsyncError(response)
  if (promptError !== undefined) {
    const error = createPromptAsyncError("promptAsync returned error", promptError)
    log("[ralph-loop] continuation prompt rejected", {
      sessionID: options.sessionID,
      error: String(error),
    })
    return { status: "rejected", error }
  }

  log("[ralph-loop] continuation injected", { sessionID: options.sessionID })
  return { status: "dispatched" }
}
