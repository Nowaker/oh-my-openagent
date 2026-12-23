import { deepMerge, isRecord } from "@oh-my-opencode/utils"
import { log } from "../../shared"
import { resolveSessionEventID } from "../../shared/event-session-id"
import { getMessageVariant } from "../../shared/message-variant"
import { typedPromptText } from "../../shared/typed-prompt-text"
import { detectThinkKeyword } from "./detector"
import { isAlreadyHighVariant } from "./switcher"

type PromptPart = { type: string; text?: string; [key: string]: unknown }

export function createThinkModeHook() {
  /** The message of each session that asked for more thinking. Its effort is never stored: OpenCode would keep it as the session's own. */
  const askedToThink = new Map<string, string>()
  const releaseSession = (sessionID: string): void => {
    askedToThink.delete(sessionID)
  }

  return {
    releaseSession,
    "chat.message": async (
      input: { sessionID: string },
      output: { message: Record<string, unknown>; parts: PromptPart[] },
    ): Promise<void> => {
      const { id, model } = output.message
      if (typeof id !== "string" || !isRecord(model) || typeof model.modelID !== "string") return
      if (getMessageVariant(output.message) !== undefined || isAlreadyHighVariant(model.modelID)) return
      if (!detectThinkKeyword(typedPromptText(input.sessionID, output.parts))) return
      askedToThink.set(input.sessionID, id)
      log("Think mode: high effort for this message", { sessionID: input.sessionID })
    },

    /** Sends the model's `high` options with every request that answers the message, and with no other. */
    "chat.params": async (input: unknown, output: unknown): Promise<void> => {
      if (!isRecord(input) || !isRecord(input.message) || !isRecord(input.model) || !isRecord(output)) return
      const { sessionID, message, model } = input
      if (typeof sessionID !== "string" || askedToThink.get(sessionID) !== message.id) return
      // A title or a summary is written for the same message by an agent of its own.
      const agent = isRecord(input.agent) ? input.agent.name : input.agent
      if (agent !== message.agent) return
      const high = isRecord(model.variants) ? model.variants.high : undefined
      if (isRecord(high)) output.options = deepMerge(isRecord(output.options) ? output.options : {}, high)
    },

    event: async ({ event }: { event: { type: string; properties?: unknown } }) => {
      if (event.type === "session.deleted") {
        const sessionID = resolveSessionEventID(event.properties)
        if (sessionID) releaseSession(sessionID)
      }
    },
  }
}
