import { lastTurnMessage, wasCutOff } from "../shared/last-turn-messages"
import type { MessageWithInfo } from "./types"

/** Whether the last turn, or a compaction after it, was aborted or stopped by a person: nothing may start it again. */
export function isLastAssistantMessageAborted(messages: MessageWithInfo[]): boolean {
  return wasCutOff(lastTurnMessage(messages)?.info)
}
