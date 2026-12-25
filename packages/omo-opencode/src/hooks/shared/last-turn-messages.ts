import type { PluginInput } from "@opencode-ai/plugin"
import { isCompaction } from "../../features/background-agent/session-stopped-on-error"
import { log, normalizeSDKResponse } from "../../shared"
import type { MessageWithInfo } from "../todo-continuation-enforcer/types"

/** How many of the newest messages are read to find the last turn: more when the first hold none. */
const LAST_TURN_WINDOWS = [20, 100] as const

/**
 * The newest messages of a session, as many as it takes to hold its last turn. Never without a limit: the prompt gate,
 * whose last check asks this, gives it 5 s.
 */
export async function readLastTurnMessages(ctx: PluginInput, sessionID: string): Promise<MessageWithInfo[] | "unreadable"> {
  try {
    let messages: MessageWithInfo[] = []
    for (const limit of LAST_TURN_WINDOWS) {
      const response = await ctx.client.session.messages({
        path: { id: sessionID },
        query: { directory: ctx.directory, limit },
      })
      if (typeof response === "object" && response !== null && "error" in response && response.error) return "unreadable"
      messages = normalizeSDKResponse(response, [] as MessageWithInfo[], { preferResponseOnMissingData: true })
      if (!Array.isArray(messages)) return "unreadable"
      if (messages.length < limit || messages.some((message) => message.info?.role === "assistant" && !isCompaction(message))) break
    }
    return messages
  } catch (error) {
    log("[last-turn] Could not read the last turn", { sessionID, error: String(error) })
    return "unreadable"
  }
}
