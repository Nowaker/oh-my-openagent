import { endedEarly } from "../../features/background-agent/session-stopped-on-error"
import type { MessageInfo } from "./types"

/** Whether the last turn was aborted or, by the engine's `ended`, stopped by a person: nothing may start it again. */
export function isLastAssistantMessageAborted(messages: Array<{ info?: MessageInfo }>): boolean {
  if (!messages || messages.length === 0) return false

  const assistantMessages = messages.filter((message) => message.info?.role === "assistant")
  if (assistantMessages.length === 0) return false

  const lastAssistant = assistantMessages[assistantMessages.length - 1]
  if (endedEarly(lastAssistant.info)) return true

  const errorName = lastAssistant.info?.error?.name

  if (!errorName) return false

  return errorName === "MessageAbortedError" || errorName === "AbortError"
}
