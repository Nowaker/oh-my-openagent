import { log, normalizeSDKResponse } from "../../shared"
import { answerModel } from "../../shared/answer-model"
import type { BackgroundTaskNotificationResult } from "./background-task-notification-template"
import type { OpencodeClient } from "./opencode-client"
import { isCompaction, lastTurnEndedEarly } from "./session-stopped-on-error"

/** Longest final answer a completion notice carries inline; past it the notice points at `background_output`. */
export const TASK_NOTIFICATION_RESULT_MAX_CHARS = 6000

/* The final answer is in the newest messages; reading the whole transcript of a long child would be wasted work. */
const RESULT_MESSAGE_WINDOW = 20

type ResultPart = { type?: string; text?: string; synthetic?: boolean }
type ResultMessage = { info?: { role?: string; time?: { created?: number }; ended?: unknown; error?: unknown; summary?: unknown }; parts?: ResultPart[] }

/** The newest assistant message that has any text, and that text without compaction summaries, reasoning or synthetic parts. */
function finalAnswer(messages: readonly ResultMessage[]): { readonly text: string; readonly message: ResultMessage } | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message?.info?.role !== "assistant" || isCompaction(message)) continue
    const text = (message.parts ?? [])
      .filter((part) => part.type === "text" && !part.synthetic && part.text)
      .map((part) => part.text!.trim())
      .filter((part) => part.length > 0)
      .join("\n\n")
    if (text) return { text, message }
  }
  return undefined
}

export function finalAssistantText(messages: readonly ResultMessage[]): string | undefined {
  return finalAnswer(messages)?.text
}

export function capNotificationResult(
  text: string,
  maxChars = TASK_NOTIFICATION_RESULT_MAX_CHARS,
): BackgroundTaskNotificationResult {
  if (text.length <= maxChars) return { text, truncated: false }
  return {
    text: `${text.slice(0, maxChars).trimEnd()}\n[... ${text.length - maxChars} more characters]`,
    truncated: true,
  }
}

/**
 * The child's final answer for its completion notice, or undefined when it cannot be read; empty for a turn a person
 * ended before the child had written anything. A fork child's session
 * or resumed child's transcript includes other turns, so bound the read to the reported run.
 */
export async function readTaskNotificationResult(
  client: OpencodeClient,
  sessionID: string,
  directory: string,
  window?: { readonly since?: number; readonly until?: number; readonly maxChars?: number },
): Promise<BackgroundTaskNotificationResult | undefined> {
  const read = async (limit?: number): Promise<ResultMessage[]> => {
    const response = await client.session.messages({
      path: { id: sessionID },
      query: { directory, ...(limit !== undefined && { limit }) },
    })
    const messages = normalizeSDKResponse(response, [] as ResultMessage[], { preferResponseOnMissingData: true })
    return Array.isArray(messages) ? messages : []
  }
  const ofRun = (messages: readonly ResultMessage[]) => messages.filter((message) => {
    const created = message.info?.time?.created
    if (window?.since !== undefined && (created === undefined || created < window.since)) return false
    return window?.until === undefined || created === undefined || created <= window.until
  })
  try {
    let all = await read(RESULT_MESSAGE_WINDOW)
    // Notices after the answer can fill the newest messages. Then the whole history is read, once for this notice: the
    // messages route takes only a limit, no cursor, so any larger limit could be filled by notices just the same. A window
    // that is not full, or that reaches back to before the run, already holds all of the run.
    const reachesRunStart = window?.since !== undefined &&
      all.some((message) => (message.info?.time?.created ?? Number.POSITIVE_INFINITY) < window.since!)
    if (all.length >= RESULT_MESSAGE_WINDOW && !reachesRunStart && finalAssistantText(ofRun(all)) === undefined) {
      all = await read()
    }
    const own = ofRun(all)
    const answer = finalAnswer(own)
    const ended = lastTurnEndedEarly(own)
    if (answer === undefined && !ended) return undefined
    const answeredBy = answerModel(answer?.message.info)
    return { ...capNotificationResult(answer?.text ?? "", window?.maxChars), ...(answeredBy && { answeredBy }), ...(ended && { ended }) }
  } catch (error) {
    log("[background-agent] Could not read the child's final answer for its notification:", {
      sessionID,
      error: String(error),
    })
    return undefined
  }
}
