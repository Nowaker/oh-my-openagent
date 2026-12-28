import { answerInTime } from "../delegate-task/answer-in-time"
import type { PluginInput } from "@opencode-ai/plugin"
import { z } from "zod"
import {
  CHILD_HISTORY_WINDOW,
  type EarlierMessages,
  earlierMessages,
  endedEarlyNote,
  getStoppedSessionError,
  isCompaction,
  lastTurnEndedEarly,
  messagesOfRun,
} from "../../features/background-agent/session-stopped-on-error"
import { log, normalizeSDKResponse } from "../../shared"
import { consumeNewMessages } from "../../shared/session-cursor"

interface SDKMessage {
  info?: { id?: string; parentID?: string; role?: string; error?: unknown; ended?: unknown; time?: { created?: number } }
  parts?: Array<{ type: string; text?: string; content?: string | Array<{ type: string; text?: string }> }>
}

const textPartSchema = z.object({ type: z.string(), text: z.string().optional() })
const syncReplySchema = z.object({
  info: z.object({
    id: z.string().min(1),
    role: z.literal("assistant"),
    sessionID: z.string(),
    error: z.unknown().optional(),
    summary: z.unknown().optional(),
    time: z.object({ created: z.number() }).optional(),
  }),
  parts: z.array(textPartSchema.extend({ content: z.union([z.string(), z.array(textPartSchema)]).optional() })),
})

export type SyncReply = z.infer<typeof syncReplySchema>

export function readSyncReply(response: unknown, sessionID: string): SyncReply | undefined {
  const result = syncReplySchema.safeParse(
    normalizeSDKResponse<unknown>(response, undefined, {
      preferResponseOnMissingData: true,
    }),
  )
  // A compaction's summary is not the child's reply.
  if (result.success && result.data.info.sessionID === sessionID && !isCompaction(result.data)) return result.data
}

/** What a child held before it is prompted again, or undefined when that cannot be read. */
export async function readEarlierMessages(sessionID: string, ctx: PluginInput): Promise<EarlierMessages | undefined> {
  try {
    const result = await answerInTime(
      ctx.client.session.messages({ path: { id: sessionID }, query: { limit: CHILD_HISTORY_WINDOW } }),
    )
    if (!result || result.error) return undefined
    const messages = normalizeSDKResponse(result, [] as Parameters<typeof earlierMessages>[0], { preferResponseOnMissingData: true })
    return earlierMessages(messages, messages.length < CHILD_HISTORY_WINDOW)
  } catch (error) {
    log(`[call_omo_agent] Could not read what the child held before its prompt:`, { sessionID, error: String(error) })
    return undefined
  }
}

export async function processMessages(
  sessionID: string,
  ctx: PluginInput,
  syncReply?: SyncReply,
  earlier?: EarlierMessages,
  /** What to return for a child that wrote nothing, which otherwise throws. */
  whenEmpty?: string,
): Promise<string> {
  const all: SDKMessage[] = syncReply ? [syncReply] : await readMessages(sessionID, ctx)
  // The cursor below forgets what it handed out when OMO restarts; what the child held before its prompt does not.
  const messages = earlier && !syncReply ? messagesOfRun(all, earlier) : all
  log(`[call_omo_agent] Got ${messages.length} messages`)

  // Include both assistant messages AND tool messages
  // Tool results (grep, glob, bash output) come from role "tool"
  const relevantMessages = messages.filter(
    (m) => (m.info?.role === "assistant" || m.info?.role === "tool") && !isCompaction(m),
  )

  if (relevantMessages.length === 0) {
    if (whenEmpty !== undefined) return whenEmpty
    log(`[call_omo_agent] No assistant or tool messages found`)
    log(`[call_omo_agent] All messages:`, JSON.stringify(messages, null, 2))
    throw new Error("No assistant or tool response found")
  }

  log(`[call_omo_agent] Found ${relevantMessages.length} relevant messages`)

  const sortedMessages = [...relevantMessages].sort((a, b) => {
    const timeA = a.info?.time?.created ?? 0
    const timeB = b.info?.time?.created ?? 0
    return timeA - timeB
  })

  const newMessages = consumeNewMessages(sessionID, sortedMessages)

  // Text written before an error is not the child's answer, and the error must reach the caller.
  const failedTurn = getStoppedSessionError(sortedMessages, { ignoreAborts: true })
  if (failedTurn) return `Error: The subagent stopped on an error: ${failedTurn}`

  const ended = lastTurnEndedEarly(sortedMessages)
  const note = ended ? `${endedEarlyNote(ended)}\n\n` : ""

  if (newMessages.length === 0) {
    return `${note}No new output since last check.`
  }

  // Extract content from ALL messages, not just the last one
  // Tool results may be in earlier messages while the final message is empty
  const extractedContent: string[] = []

  for (const message of newMessages) {
    for (const part of message.parts ?? []) {
      // Handle both "text" and "reasoning" parts (thinking models use "reasoning")
      if ((part.type === "text" || part.type === "reasoning") && part.text) {
        extractedContent.push(part.text)
      } else if ((part.type as string) === "tool_result") {
        // Tool results contain the actual output from tool calls
        const toolResult = part as { content?: string | Array<{ type: string; text?: string }> }
        if (typeof toolResult.content === "string" && toolResult.content) {
          extractedContent.push(toolResult.content)
        } else if (Array.isArray(toolResult.content)) {
          // Handle array of content blocks
          for (const block of toolResult.content) {
            if ((block.type === "text" || block.type === "reasoning") && block.text) {
              extractedContent.push(block.text)
            }
          }
        }
      }
    }
  }

  const responseText = extractedContent.filter((text) => text.length > 0).join("\n\n")

  log(`[call_omo_agent] Got response, length: ${responseText.length}`)

  return note + (responseText || (whenEmpty ?? ""))
}

async function readMessages(sessionID: string, ctx: PluginInput) {
  const result = await answerInTime(ctx.client.session.messages({ path: { id: sessionID } }))
  if (!result) {
    throw new Error(`The child ${sessionID} ended its turn, but its messages could not be read in time. Call again with session_id="${sessionID}" and ask for the result.`)
  }
  if (result.error) {
    log(`[call_omo_agent] Messages error:`, result.error)
    throw new Error(`Failed to get messages: ${result.error}`)
  }
  return result.data
}
