import { isCompaction, lastTurnEndedEarly } from "../../features/background-agent/session-stopped-on-error"
import type { MessageWithInfo } from "./types"

/**
 * Whether the last turn was aborted or, by the engine's `ended`, stopped by a person: nothing may start it again. A
 * compaction after it is no turn; only a later answer ends the hold.
 */
export function isLastAssistantMessageAborted(messages: MessageWithInfo[]): boolean {
  if (!messages || messages.length === 0) return false

  if (lastTurnEndedEarly(messages)) return true

  const lastTurn = messages.findLast((message) => message.info?.role === "assistant" && !isCompaction(message))
  const errorName = lastTurn?.info?.error?.name

  if (!errorName) return false

  return errorName === "MessageAbortedError" || errorName === "AbortError"
}
