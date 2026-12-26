import type { PluginInput } from "@opencode-ai/plugin"
import { findNearestMessageWithFields, findNearestMessageWithFieldsFromSDK } from "../../features/hook-message-injector"
import { findNewestUsefulSDKMessage } from "../../features/hook-message-injector/sdk-message-lookup"
import { getMessageDir, isSqliteBackend, normalizePromptTools } from "../../shared"
import { scanSessionMessagePages } from "../../shared/recent-session-messages"
import type { ModelInfo } from "./types"

type PromptContext = {
  model?: ModelInfo
  tools?: Record<string, boolean>
}

type ModelMessage = {
  id?: string
  info?: {
    id?: string
    model?: ModelInfo
    modelID?: string
    providerID?: string
    variant?: string
    tools?: Record<string, boolean | "allow" | "deny" | "ask">
    time?: { created?: number }
  }
}

const createdAt = (message: ModelMessage | undefined): number => message?.info?.time?.created ?? Number.NEGATIVE_INFINITY

function newestFirst(left: ModelMessage, right: ModelMessage): number {
  if (createdAt(left) !== createdAt(right)) return createdAt(right) - createdAt(left)
  return (right.id ?? "").localeCompare(left.id ?? "")
}

function resolveMessageModel(info: ModelMessage["info"]): ModelInfo | undefined {
  if (info?.model?.providerID && info.model.modelID) return info.model
  if (info?.providerID && info.modelID) return { providerID: info.providerID, modelID: info.modelID, variant: info.variant }
}

type RecentPromptContextDeps = {
  isSqliteBackend: typeof isSqliteBackend
  getMessageDir: typeof getMessageDir
  findNearestMessageWithFields: typeof findNearestMessageWithFields
  findNearestMessageWithFieldsFromSDK: typeof findNearestMessageWithFieldsFromSDK
}

const defaultDeps: RecentPromptContextDeps = {
  isSqliteBackend,
  getMessageDir,
  findNearestMessageWithFields,
  findNearestMessageWithFieldsFromSDK,
}

export async function resolveRecentPromptContextForSession(
  ctx: PluginInput,
  sessionID: string,
  deps: RecentPromptContextDeps = defaultDeps,
): Promise<PromptContext> {
  try {
    let newest: ModelMessage | undefined
    let newestUseful: ReturnType<typeof findNewestUsefulSDKMessage>
    const sqlite = deps.isSqliteBackend()
    const outcome = await scanSessionMessagePages<ModelMessage>(ctx.client, { sessionID, caller: "resolveRecentPromptContextForSession" }, (page, { firstPage }) => {
      if (firstPage) {
        newest = undefined
        newestUseful = undefined
      }
      let pageNewest: ModelMessage | undefined
      for (const message of page) {
        if (resolveMessageModel(message.info) && (!pageNewest || newestFirst(message, pageNewest) < 0)) pageNewest = message
      }
      if (pageNewest && (!newest || newestFirst(pageNewest, newest) <= 0)) newest = pageNewest
      if (newest && createdAt(newest) > createdAt(page[0])) return "stop"
      if (!newest && sqlite) {
        const useful = findNewestUsefulSDKMessage(page)
        if (useful && (!newestUseful || useful.createdAt > newestUseful.createdAt ||
          (useful.createdAt === newestUseful.createdAt && useful.id.localeCompare(newestUseful.id) >= 0))) {
          newestUseful = useful
        }
      }
    })
    const rowModel = resolveMessageModel(newest?.info)
    if (rowModel) {
      return {
        model: {
          providerID: rowModel.providerID,
          modelID: rowModel.modelID,
          ...(rowModel.variant ? { variant: rowModel.variant } : {}),
        },
        tools: normalizePromptTools(newest?.info?.tools),
      }
    }
    if (sqlite && outcome === "end") return { tools: normalizePromptTools(newestUseful?.stored?.tools) }
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error
    }
    // ignore - fallback to message storage
  }

  let currentMessage = null
  if (deps.isSqliteBackend()) {
    currentMessage = await deps.findNearestMessageWithFieldsFromSDK(ctx.client, sessionID)
  } else {
    const messageDir = deps.getMessageDir(sessionID)
    currentMessage = messageDir ? deps.findNearestMessageWithFields(messageDir) : null
  }
  const model = currentMessage?.model
  const tools = normalizePromptTools(currentMessage?.tools)
  if (!model?.providerID || !model?.modelID) {
    return { tools }
  }
  return {
    model: {
      providerID: model.providerID,
      modelID: model.modelID,
      ...(model.variant ? { variant: model.variant } : {}),
    },
    tools,
  }
}
