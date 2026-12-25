import type { PluginInput } from "@opencode-ai/plugin"
import { endedEarly, isCompaction } from "../../features/background-agent/session-stopped-on-error"
import { isRecord, log, normalizeSDKResponse } from "../../shared"
import type { MessageInfo, MessageWithInfo } from "../todo-continuation-enforcer/types"

const ABORT_ERROR_NAMES: ReadonlySet<unknown> = new Set(["MessageAbortedError", "AbortError"])

/** Whether an assistant message was aborted or, by the engine's `ended`, is where a person stopped the turn. */
export function wasCutOff(info: MessageInfo | undefined): boolean {
  return endedEarly(info) !== undefined || ABORT_ERROR_NAMES.has(info?.error?.name)
}

/** The causes of an abort nobody asked for: the engine shut down, or its process died and Vibeterm closed the message. */
const LOST_PROCESS_CAUSES: ReadonlySet<unknown> = new Set(["dispose", "killed"])

function lostItsProcess(info: MessageInfo): boolean {
  const data = info.error?.data
  return endedEarly(info) === undefined && isRecord(data) && LOST_PROCESS_CAUSES.has(data.cause)
}

/**
 * The assistant message that tells whether a session may be prompted to go on. A compaction is no turn, so it is the one
 * before it; but a compaction that was itself cut off stopped the session there, also when a later one has finished. Only
 * one that lost its process, which nobody stopped, no longer counts then.
 */
export function lastTurnMessage(messages: readonly MessageWithInfo[]): MessageWithInfo | undefined {
  let compacted = false
  return messages.findLast((message) => {
    const { info } = message
    if (info?.role !== "assistant") return false
    if (!isCompaction(message)) return true
    if (wasCutOff(info)) return !(compacted && lostItsProcess(info))
    compacted ||= info.finish != null && info.error == null
    return false
  })
}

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
      if (messages.length < limit || lastTurnMessage(messages) !== undefined) break
    }
    return messages
  } catch (error) {
    log("[last-turn] Could not read the last turn", { sessionID, error: String(error) })
    return "unreadable"
  }
}
