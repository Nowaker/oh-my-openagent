import { log } from "../logger"
import {
  messageCompleted,
  messageFinish,
  messageHasQuestionTool,
  messageHasSubstantiveAssistantOutput,
  messageHasTerminalError,
  messageHasUnresolvedTool,
  messageHasWaitingTool,
  messageHasInternalInitiatorMarker,
  messageIsSyntheticOrInternalUser,
  messageIsTerminalNoReplyUser,
  messageRole,
} from "./prompt-message-state"
import { isRecord } from "../record-type-guard"
import { withDispatchTimeout } from "./timing"
import type { PromptDispatchClient, PromptMessagesQuery, PromptSessionName } from "./types"

function getPromptQuery(input: unknown): PromptMessagesQuery {
  if (!isRecord(input)) {
    return { directory: "" }
  }
  const query = input.query
  if (!isRecord(query)) {
    return { directory: "" }
  }

  const promptQuery: PromptMessagesQuery = { directory: "" }
  if (typeof query.directory === "string") {
    return typeof query.limit === "number"
      ? { directory: query.directory, limit: query.limit }
      : { directory: query.directory }
  }
  if (typeof query.limit === "number") {
    return { ...promptQuery, limit: query.limit }
  }
  return promptQuery
}

function getMessagesData(response: unknown): unknown[] | undefined {
  if (Array.isArray(response)) return response
  if (isRecord(response) && response.error == null && Array.isArray(response.data)) return response.data
  return undefined
}

export function latestAssistantTurnHasUnansweredQuestion(messages: unknown[]): boolean {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    const role = messageRole(message)
    if (role === "assistant") {
      return messageHasQuestionTool(message)
    }
    if (role === "user") {
      if (messageIsSyntheticOrInternalUser(message)) {
        continue
      }
      return false
    }
  }
  return false
}

export function latestAssistantTurnBlocksInternalPrompt(messages: unknown[]): boolean {
  return assistantTurnBlocksPrompt(messages) === true
}

function assistantTurnBlocksPrompt(messages: unknown[]): boolean | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    const role = messageRole(message)
    if (role === "assistant") {
      if (messageHasQuestionTool(message)) {
        return true
      }
      const finish = messageFinish(message)
      if (finish === "tool-calls") {
        return !isRecord(message) || !Array.isArray(message.parts) || messageHasUnresolvedTool(message)
      }
      if ((finish === undefined || finish === "unknown") && !messageHasSubstantiveAssistantOutput(message)) {
        return !(messageCompleted(message) && messageHasTerminalError(message))
      }
      if (messageCompleted(message)) {
        return false
      }
      if (finish === true) {
        return false
      }
      if (finish === undefined || finish === "unknown") {
        return true
      }
      if (!isRecord(message) || !Array.isArray(message.parts)) {
        return finish === "tool-calls"
      }
      return messageHasWaitingTool(message)
    }
    if (role === "user") {
      if (messageIsSyntheticOrInternalUser(message)) {
        if (messageIsTerminalNoReplyUser(message)) {
          continue
        }
        if (messageHasInternalInitiatorMarker(message)) continue
        return true
      }
      return false
    }
  }
  return undefined
}

export async function readPromptHistorySafety<TInput>(args: {
  readonly client: PromptDispatchClient
  readonly sessionID: string
  readonly input: TInput
  readonly sessionName: PromptSessionName
  readonly source: string
  readonly timeoutMs: number
}): Promise<"safe" | "blocked" | "unknown" | "clipped"> {
  const session = args.client.session
  if (typeof session?.messages !== "function") {
    return "unknown"
  }
  const messages = session.messages.bind(session)
  const abort = new AbortController()

  try {
    const query = getPromptQuery(args.input)
    const response = await withDispatchTimeout(
      messages({
        path: { id: args.sessionID },
        query,
        signal: abort.signal,
      }),
      args.timeoutMs,
      `[prompt-async-gate] ${args.sessionName} session.messages`,
    )
    const data = getMessagesData(response)
    if (!data || data.some((row) => !isRecord(row) || Array.isArray(row) ||
      (row.info !== undefined && (!isRecord(row.info) || Array.isArray(row.info))) ||
      (query.limit !== undefined && !["user", "assistant", "tool"].includes(messageRole(row) ?? "")) ||
      (row.parts !== undefined && (!Array.isArray(row.parts) || row.parts.some((part: unknown) =>
        !isRecord(part) || Array.isArray(part) || typeof part.type !== "string"))))) {
      return "unknown"
    }
    const blocks = assistantTurnBlocksPrompt(data)
    if (blocks !== undefined) return blocks ? "blocked" : "safe"
    return query.limit !== undefined && query.limit > 0 && data.length >= query.limit ? "clipped" : "safe"
  } catch (error) {
    log("[prompt-async-gate] latest assistant prompt-block check failed", {
      sessionID: args.sessionID,
      source: args.source,
      error: String(error),
    })
    return "unknown"
  } finally {
    abort.abort()
  }
}
