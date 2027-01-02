import type { SessionMessage } from "./executor-types"
import { storedNoticeField } from "@oh-my-opencode/utils/background-notice"
import { isTerminalNoReplyUserMessage } from "../../shared"
import { extractErrorMessage, extractErrorStatusCode } from "../../features/background-agent/error-classifier"
import { endedEarly, isCompaction, isUnfinishedStep, readLastTurn } from "../../features/background-agent/session-stopped-on-error"

const TASK_NOTICE = /^\s*<system-reminder>\r?\n\[BACKGROUND TASK /

type LastSessionTurns = {
  readonly lastAssistant: SessionMessage | undefined
  readonly lastRelevantUser: SessionMessage | undefined
}

/** A notice about the child's own background tasks that was stored without starting a turn: no prompt that waits for an answer. */
function isTurnlessTaskNotice(message: SessionMessage): boolean {
  return isTerminalNoReplyUserMessage(message) && (message.parts ?? []).some((part) =>
    part.type === "text" && (TASK_NOTICE.test(part.text ?? "") || storedNoticeField(part, "call") === "background_task"))
}

function getLastSessionTurns(messages: readonly SessionMessage[]): LastSessionTurns {
  let lastRelevantUser: SessionMessage | undefined
  let lastAssistant: SessionMessage | undefined

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg === undefined || isCompaction(msg)) continue
    if (!lastAssistant && msg.info?.role === "assistant") lastAssistant = msg
    if (!lastRelevantUser && msg.info?.role === "user" && !isTurnlessTaskNotice(msg)) {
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
  const error = findTerminalSessionError(messages)
  return error === undefined ? null : extractErrorMessage(error) || "Session error"
}

/** The HTTP status of that error, whose words may say nothing about a limit or an overload. */
export function getTerminalSessionErrorStatus(messages: readonly SessionMessage[]): number | undefined {
  return extractErrorStatusCode(findTerminalSessionError(messages))
}

function findTerminalSessionError(messages: readonly SessionMessage[]): unknown {
  const { lastAssistant, lastRelevantUser } = getLastSessionTurns(messages)
  if (lastRelevantUser?.info?.id && lastAssistant?.info?.id && lastAssistant.info.id <= lastRelevantUser.info.id) {
    return undefined
  }
  // An ESC in the middle of a step leaves an error too, but the turn is over and what the child wrote is its result.
  if (endedEarly(lastAssistant?.info)) return undefined
  // The messages API reports a running assistant turn with `error: null`; only a set error ends the session.
  return lastAssistant?.info?.error ?? undefined
}
