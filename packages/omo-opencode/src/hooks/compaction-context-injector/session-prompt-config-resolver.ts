import { getSessionAgent } from "../../features/claude-code-session-state"
import type { CompactionAgentConfigCheckpoint } from "../../shared/compaction-agent-config-checkpoint"
import { log } from "../../shared/logger"
import { normalizeSDKResponse } from "../../shared/normalize-sdk-response"
import { normalizePromptTools } from "../../shared/prompt-tools"
import { messageResponseHeader, scanSessionMessagePages } from "../../shared/recent-session-messages"
import { getSessionModel } from "../../shared/session-model-state"
import { getSessionTools } from "../../shared/session-tools-store"
import { isCompactionAgent } from "./session-id"
import { resolveValidatedModel } from "./validated-model"

type SessionMessage = {
  parts?: unknown[]
  info?: {
    id?: string
    agent?: string
    model?: {
      providerID?: string
      modelID?: string
    }
    providerID?: string
    modelID?: string
    tools?: Record<string, boolean | "allow" | "deny" | "ask">
  }
}

type ResolverContext = {
  client: {
    session: {
      messages: (input: { path: { id: string }; query?: { limit?: number; parts?: false } }) => Promise<unknown>
    }
  }
  directory: string
}

export async function resolveSessionPromptConfig(
  ctx: ResolverContext,
  sessionID: string,
  caller = "capture",
): Promise<CompactionAgentConfigCheckpoint> {
  const storedModel = getSessionModel(sessionID)
  const initialConfig: CompactionAgentConfigCheckpoint = {
    agent: getSessionAgent(sessionID),
    tools: getSessionTools(sessionID),
  }
  let promptConfig = { ...initialConfig }
  let pages = 0
  let bytes = 0
  let unmeasuredPages = 0
  let stopReason = "error"

  try {
    stopReason = await scanSessionMessagePages<SessionMessage>(
      ctx.client,
      {
        sessionID,
        caller: "resolveSessionPromptConfig",
        parts: false,
        onResponse: (response) => {
          pages++
          const length = messageResponseHeader(response, "content-length")
          if (length !== undefined && /^\d+$/.test(length)) bytes += Number(length)
          else {
            const page = normalizeSDKResponse(response, [] as SessionMessage[])
            // Some in-process responses have no length. Don't re-encode old engines' full parts to measure them.
            if (page.every((message) => Array.isArray(message.parts) && message.parts.length === 0)) {
              bytes += Buffer.byteLength(JSON.stringify(page))
            } else unmeasuredPages++
          }
        },
      },
      (recent, { firstPage }) => {
        if (firstPage) promptConfig = { ...initialConfig }
        fillPromptConfig(promptConfig, recent)
        if (promptConfig.agent && promptConfig.model && promptConfig.tools) return "stop"
      },
    )
  } catch (error) {
    log("[compaction-context-injector] Failed to resolve prompt config from messages", {
      sessionID,
      directory: ctx.directory,
      error: String(error),
    })
    throw error
  } finally {
    log("[compaction-context-injector] Prompt config lookup", {
      sessionID, caller, pages, stopReason,
      responseBytes: unmeasuredPages === 0 ? bytes : undefined,
      unmeasuredPages,
      missingFields: [!promptConfig.agent && "agent", !promptConfig.model && !storedModel && "model", !promptConfig.tools && "tools"].filter(Boolean),
    })
  }

  if (!promptConfig.model && storedModel) {
    promptConfig.model = storedModel
  }

  return promptConfig
}

function fillPromptConfig(config: CompactionAgentConfigCheckpoint, messages: SessionMessage[]) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const info = messages[index].info
    if (!config.agent && info?.agent && !isCompactionAgent(info.agent)) config.agent = info.agent
    if (!config.model) {
      const model = resolveValidatedModel(info)
      if (model) config.model = model
    }
    if (!config.tools) {
      const tools = normalizePromptTools(info?.tools)
      if (tools) config.tools = tools
    }
    if (config.agent && config.model && config.tools) break
  }
}

export async function resolveLatestSessionPromptConfig(
  ctx: ResolverContext,
  sessionID: string,
): Promise<CompactionAgentConfigCheckpoint> {
  try {
    const response = await ctx.client.session.messages({ path: { id: sessionID }, query: { limit: 1, parts: false } })
    const messages = normalizeSDKResponse(response, [] as SessionMessage[], {
      preferResponseOnMissingData: true,
    })
    const latestInfo = messages.at(-1)?.info

    if (!latestInfo) {
      return {}
    }

    const model = resolveValidatedModel(latestInfo)
    const tools = normalizePromptTools(latestInfo.tools)

    return {
      ...(latestInfo.agent ? { agent: latestInfo.agent } : {}),
      ...(model ? { model } : {}),
      ...(tools ? { tools } : {}),
    }
  } catch (error) {
    log("[compaction-context-injector] Failed to resolve latest prompt config", {
      sessionID,
      directory: ctx.directory,
      error: String(error),
    })
    return {}
  }
}
