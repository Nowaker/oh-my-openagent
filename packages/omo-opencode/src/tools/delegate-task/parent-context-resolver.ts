import type { ToolContextWithMetadata } from "./types"
import type { OpencodeClient } from "./types"
import type { ParentContext } from "./executor-types"
import { resolveMessageContext } from "../../features/hook-message-injector"
import { getSessionAgent } from "../../features/claude-code-session-state"
import { log } from "../../shared/logger"
import { getMessageDir } from "../../shared/opencode-message-dir"
import { readEffectiveAutoSwitchRoute } from "../../plugin/auto-switch"
import { isRecord } from "../../shared/record-type-guard"

const CALLING_MESSAGE_READ_TIMEOUT_MS = 5_000

/**
 * The model of the message that is making the call. The session's newest prompt can name another one: a prompt that
 * waits for the next turn, or a notice, is already in the history while this step still runs.
 */
async function readCallingModel(ctx: ToolContextWithMetadata, client: OpencodeClient): Promise<ParentContext["model"]> {
  if (typeof client.session?.message !== "function") return undefined
  try {
    const response = await client.session.message({
      path: { id: ctx.sessionID, messageID: ctx.messageID },
      signal: AbortSignal.timeout(CALLING_MESSAGE_READ_TIMEOUT_MS),
    })
    const info = isRecord(response) && isRecord(response.data) && isRecord(response.data.info) ? response.data.info : undefined
    const model = isRecord(info?.model) ? info.model : info
    if (typeof model?.providerID === "string" && typeof model.modelID === "string") {
      const variant = model.variant ?? info?.variant
      return {
        providerID: model.providerID,
        modelID: model.modelID,
        ...(typeof variant === "string" && variant ? { variant } : {}),
      }
    }
    log("[task] The calling message names no model; using the session's history", { sessionID: ctx.sessionID, messageID: ctx.messageID })
  } catch (error) {
    log("[task] Could not read the calling message; using the session's history", {
      sessionID: ctx.sessionID, messageID: ctx.messageID, error: String(error),
    })
  }
  return undefined
}

export async function resolveParentContext(
  ctx: ToolContextWithMetadata,
  client: OpencodeClient,
): Promise<ParentContext> {
  const effective = readEffectiveAutoSwitchRoute(ctx)
  if (effective) {
    const { agent, ...model } = effective
    return { sessionID: ctx.sessionID, messageID: ctx.messageID, agent, model }
  }

  const messageDir = getMessageDir(ctx.sessionID)
  const { prevMessage, firstMessageAgent } = await resolveMessageContext(ctx.sessionID, client, messageDir, ctx.agent == null)
  const sessionAgent = getSessionAgent(ctx.sessionID)
  const parentAgent = ctx.agent ?? sessionAgent ?? firstMessageAgent ?? prevMessage?.agent

  log("[task] parentAgent resolution", {
    sessionID: ctx.sessionID,
    messageDir,
    ctxAgent: ctx.agent,
    sessionAgent,
    firstMessageAgent,
    prevMessageAgent: prevMessage?.agent,
    resolvedParentAgent: parentAgent,
  })

  const historyModel =
    prevMessage?.model?.providerID && prevMessage?.model?.modelID
      ? {
          providerID: prevMessage.model.providerID,
          modelID: prevMessage.model.modelID,
          ...(prevMessage.model.variant ? { variant: prevMessage.model.variant } : {}),
        }
      : undefined

  return {
    sessionID: ctx.sessionID,
    messageID: ctx.messageID,
    agent: parentAgent,
    model: (await readCallingModel(ctx, client)) ?? historyModel,
  }
}
