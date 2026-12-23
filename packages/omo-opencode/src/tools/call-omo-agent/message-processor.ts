import type { PluginInput } from "@opencode-ai/plugin"
import { z } from "zod"
import { getStoppedSessionError, isCompaction } from "../../features/background-agent/session-stopped-on-error"
import { log, normalizeSDKResponse } from "../../shared"
import { consumeNewMessages } from "../../shared/session-cursor"

interface SDKMessage {
  info?: { role?: string; error?: unknown; time?: { created?: number } }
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

export async function processMessages(sessionID: string, ctx: PluginInput, syncReply?: SyncReply): Promise<string> {
  const messages: SDKMessage[] = syncReply ? [syncReply] : await readMessages(sessionID, ctx)
  log(`[call_omo_agent] Got ${messages.length} messages`)

  // Include both assistant messages AND tool messages
  // Tool results (grep, glob, bash output) come from role "tool"
  const relevantMessages = messages.filter(
    (m) => (m.info?.role === "assistant" || m.info?.role === "tool") && !isCompaction(m),
  )

  if (relevantMessages.length === 0) {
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

  if (newMessages.length === 0) {
    return "No new output since last check."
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

  return responseText
}

async function readMessages(sessionID: string, ctx: PluginInput) {
  const result = await ctx.client.session.messages({ path: { id: sessionID } })
  if (result.error) {
    log(`[call_omo_agent] Messages error:`, result.error)
    throw new Error(`Failed to get messages: ${result.error}`)
  }
  return result.data
}
