import { isTerminalNoReplyUserMessage } from "../../shared/internal-initiator-marker"
import { isAbortError } from "../../shared/is-abort-error"
import { isRecord } from "../../shared/record-type-guard"

type SessionMessage = {
  info?: { role?: string; error?: unknown; summary?: unknown }
  parts?: ReadonlyArray<{ type?: string; text?: string; ignored?: boolean }>
}

type AssistantTurn = { readonly kind: "answered" } | { readonly kind: "errored"; readonly error: string }

/**
 * How a session's last turn stands: answered, ended on an error, or a prompt after it still waits for its answer.
 * A waiting turn carries the assistant turn behind the prompt, if there is one.
 */
export type LastTurn = AssistantTurn | { readonly kind: "waiting"; readonly behind?: AssistantTurn }

// A session.error whose session then goes idle with no output is only transient if something
// (runtime-fallback, context-window recovery) re-prompts it. This many consecutive idle polls
// that still end on the errored assistant turn means nothing did. At the 3s poll interval this
// is ~30s, above runtime-fallback's worst-case reserved-session backoff (0.5s + ... + 3s = 10.5s).
export const MIN_ERRORED_IDLE_POLLS = 10

function describeSessionError(error: unknown): string {
  if (!isRecord(error)) {
    return String(error)
  }
  const data = isRecord(error.data) ? error.data : undefined
  const message =
    typeof data?.message === "string" ? data.message : typeof error.message === "string" ? error.message : undefined
  const name = typeof error.name === "string" ? error.name : undefined
  return [name, message].filter((value): value is string => Boolean(value)).join(": ") || "unknown error"
}

/**
 * A user message that asks for no answer: an OpenCode notice (pause, unpause), whose every part is ignored text, or an
 * OMO no-reply notice. Any other user message is a prompt.
 */
function isNotice(message: SessionMessage): boolean {
  const parts = message.parts ?? []
  return (parts.length > 0 && parts.every((part) => part.type === "text" && part.ignored === true)) ||
    isTerminalNoReplyUserMessage({ info: message.info, parts })
}

/**
 * A compaction is not a turn: OpenCode's request for it is a user message with a compaction part, and its summary an
 * assistant message marked `summary`. A failed summary after a full answer leaves the answer as the result; a step
 * refused as too large carries its own error.
 */
function isCompaction(message: SessionMessage): boolean {
  return message.info?.role === "assistant"
    ? message.info.summary === true
    : (message.parts ?? []).some((part) => part.type === "compaction")
}

/** Reads the last assistant turn past any notices and compactions after it; undefined for a session with no turn yet. */
export function readLastTurn(
  messages: readonly SessionMessage[],
  options: { readonly ignoreAborts?: boolean } = {},
): LastTurn | undefined {
  let waiting = false
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    const role = message?.info?.role
    if (message && isCompaction(message)) continue
    if (role === "user") {
      if (!isNotice(message)) waiting = true
      continue
    }
    if (role !== "assistant") continue
    const error = message?.info?.error
    const turn: AssistantTurn = error === undefined || error === null || (options.ignoreAborts && isAbortError(error))
      ? { kind: "answered" }
      : { kind: "errored", error: describeSessionError(error) }
    return waiting ? { kind: "waiting", behind: turn } : turn
  }
  return waiting ? { kind: "waiting" } : undefined
}

/** The error the session's last assistant turn ended on, past any notices; with `ignoreAborts`, none for an abort. */
export function getStoppedSessionError(
  messages: readonly SessionMessage[],
  options: { readonly ignoreAborts?: boolean } = {},
): string | undefined {
  const turn = readLastTurn(messages, options)
  return turn?.kind === "errored" ? turn.error : undefined
}
