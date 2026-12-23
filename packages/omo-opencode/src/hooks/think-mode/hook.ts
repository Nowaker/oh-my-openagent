import { deepMerge, isRecord } from "@oh-my-opencode/utils"
import { log } from "../../shared"
import { resolveSessionEventID } from "../../shared/event-session-id"
import { getMessageVariant } from "../../shared/message-variant"
import { typedPromptText } from "../../shared/typed-prompt-text"
import { detectThinkKeyword } from "./detector"
import { isAlreadyHighVariant } from "./switcher"

type PromptPart = { type: string; text?: string; [key: string]: unknown }

const thinkMessages = new WeakSet<object>()

/** Whether think mode raises this message, so that a later hook doesn't give it a default effort. */
export function isThinkMessage(message: object): boolean {
  return thinkMessages.has(message)
}

export function createThinkModeHook() {
  /**
   * The messages of each session that asked for more thinking. Their effort is never stored in the message: OpenCode would
   * keep it as the session's own. A restart or a compaction in the middle of the turn ends the raise.
   */
  const askedToThink = new Map<string, Set<string>>()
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
      askedToThink.set(input.sessionID, (askedToThink.get(input.sessionID) ?? new Set()).add(id))
      thinkMessages.add(output.message)
      log("Think mode: high effort for this message", { sessionID: input.sessionID })
    },

    /** Sends the model's `high` options with every request that answers the message, and with no other. */
    "chat.params": async (input: unknown, output: unknown): Promise<void> => {
      if (!isRecord(input) || !isRecord(input.message) || !isRecord(input.model) || !isRecord(output)) return
      const { sessionID, message, model } = input
      if (typeof sessionID !== "string" || typeof message.id !== "string") return
      if (!askedToThink.get(sessionID)?.has(message.id)) return
      // A later hook or plugin configured an effort after all, and it may be more than high.
      if (getMessageVariant(message) !== undefined) return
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
