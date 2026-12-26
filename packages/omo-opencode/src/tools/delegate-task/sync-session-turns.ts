import type { SessionMessage } from "./executor-types"
import { noticeField, noticeMark } from "@oh-my-opencode/utils/background-notice"
import { isTerminalNoReplyUserMessage } from "../../shared"
import { extractErrorMessage } from "../../features/background-agent/error-classifier"
import { endedEarly, isCompaction, isUnfinishedStep, readLastTurn } from "../../features/background-agent/session-stopped-on-error"

const ALL_BACKGROUND_TASKS_COMPLETE_MARKER = "[ALL BACKGROUND TASKS COMPLETE]"

type LastSessionTurns = {
  readonly lastAssistant: SessionMessage | undefined
  readonly lastRelevantUser: SessionMessage | undefined
}

function getTextParts(message: SessionMessage): string {
  return (message.parts ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n")
}

function isInternalAllCompleteWake(message: SessionMessage): boolean {
  return isTerminalNoReplyUserMessage(message) && (getTextParts(message).includes(ALL_BACKGROUND_TASKS_COMPLETE_MARKER) ||
    (message.parts ?? []).some((part) => noticeField(noticeMark(part)?.head ?? "", "all_done") !== undefined))
}

function getLastSessionTurns(messages: readonly SessionMessage[]): LastSessionTurns {
  let lastRelevantUser: SessionMessage | undefined
  let lastAssistant: SessionMessage | undefined

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg === undefined || isCompaction(msg)) continue
    if (!lastAssistant && msg.info?.role === "assistant") lastAssistant = msg
    if (!lastRelevantUser && msg.info?.role === "user" && !isInternalAllCompleteWake(msg)) {
      lastRelevantUser = msg
    }
    if (lastRelevantUser && lastAssistant) break
  }

  return { lastAssistant, lastRelevantUser }
}

export function isSessionComplete(messages: readonly SessionMessage[]): boolean {
  const { lastAssistant, lastRelevantUser } = getLastSessionTurns(messages)

  if (!lastAssistant?.info?.finish && !endedEarly(lastAssistant?.info)) return false
  if (isUnfinishedStep(lastAssistant)) return false
  if (!lastAssistant?.info?.id) return false
  if (lastAssistant.info.parentID !== undefined) return readLastTurn(messages)?.kind !== "waiting"
  if (!lastRelevantUser?.info?.id) return false
  return lastRelevantUser.info.id < lastAssistant.info.id
}

export function getTerminalSessionError(messages: readonly SessionMessage[]): string | null {
  const { lastAssistant, lastRelevantUser } = getLastSessionTurns(messages)
  if (lastRelevantUser?.info?.id && lastAssistant?.info?.id && lastAssistant.info.id <= lastRelevantUser.info.id) {
    return null
  }
  // An ESC in the middle of a step leaves an error too, but the turn is over and what the child wrote is its result.
  if (endedEarly(lastAssistant?.info)) return null
  // The messages API reports a running assistant turn with `error: null`; only a set error ends the session.
  if (lastAssistant?.info?.error === undefined || lastAssistant.info.error === null) {
    return null
  }

  const errorMessage = extractErrorMessage(lastAssistant.info.error)
  return errorMessage && errorMessage.length > 0 ? errorMessage : "Session error"
}
