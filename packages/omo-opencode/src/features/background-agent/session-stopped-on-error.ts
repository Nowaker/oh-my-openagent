import { isTerminalNoReplyUserMessage } from "../../shared/internal-initiator-marker"
import { isAbortError } from "../../shared/is-abort-error"
import { isRecord } from "../../shared/record-type-guard"

type SessionMessage = {
  info?: { id?: string; role?: string; error?: unknown; summary?: unknown; noReply?: unknown; time?: { created?: number } }
  parts?: ReadonlyArray<{ type?: string; text?: string; ignored?: boolean }>
}

export type AssistantTurn = { readonly kind: "answered" } | { readonly kind: "errored"; readonly error: string }

/**
 * How a session's last turn stands: answered, ended on an error, or a prompt after it still waits for its answer.
 * A waiting turn carries the assistant turn behind the prompt, if there is one, and the newest waiting prompt's ID.
 */
export type LastTurn =
  | AssistantTurn
  | { readonly kind: "waiting"; readonly behind?: AssistantTurn; readonly promptID?: string; readonly promptCreated?: number }

// A session.error whose session then goes idle with no output is only transient if something
// (runtime-fallback, context-window recovery) re-prompts it. This many consecutive idle polls
// that still end on the errored assistant turn means nothing did. At the 3s poll interval this
// is ~30s, above runtime-fallback's worst-case reserved-session backoff (0.5s + ... + 3s = 10.5s).
export const MIN_ERRORED_IDLE_POLLS = 10

// A prompt stored after the last turn that the engine has not started yet. Starting one takes several database writes,
// each retried for up to 60 s while the writer is starved, and Vibeterm's start queue holds it as a pause. ~5 min at the
// 3s poll interval covers several such retries; past that, nothing is running it.
export const UNANSWERED_PROMPT_IDLE_POLLS = 100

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
 * A user message that asks for no answer: one OpenCode stored as turnless (`noReply`), an OpenCode notice (pause,
 * unpause), whose every part is ignored text, or an OMO no-reply notice. Any other user message is a prompt; an engine
 * that does not mark turnless input yet makes a note look like one, which then waits as a prompt does.
 */
function isNotice(message: SessionMessage): boolean {
  if (message.info?.noReply === true) return true
  const parts = message.parts ?? []
  return (parts.length > 0 && parts.every((part) => part.type === "text" && part.ignored === true)) ||
    isTerminalNoReplyUserMessage({ info: message.info, parts })
}

/**
 * A compaction is not a turn: OpenCode's request for it is a user message with a compaction part, and its summary an
 * assistant message marked `summary`. A failed summary after a full answer leaves the answer as the result; a step
 * refused as too large carries its own error.
 */
export function isCompaction(message: {
  readonly info?: { readonly role?: string; readonly summary?: unknown }
  readonly parts?: ReadonlyArray<{ readonly type?: string }>
}): boolean {
  return message.info?.role === "assistant"
    ? message.info.summary === true
    : (message.parts ?? []).some((part) => part.type === "compaction")
}

/**
 * Reads the last assistant turn past any notices and compactions after it; undefined for a session with no turn yet.
 * With `since`, an assistant turn created before it belongs to an earlier run and counts as no turn.
 */
export function readLastTurn(
  messages: readonly SessionMessage[],
  options: { readonly ignoreAborts?: boolean; readonly since?: number } = {},
): LastTurn | undefined {
  let waiting: { readonly kind: "waiting"; readonly promptID?: string; readonly promptCreated?: number } | undefined
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    const role = message?.info?.role
    if (message && isCompaction(message)) continue
    if (role === "user") {
      const id = message?.info?.id
      const created = message?.info?.time?.created
      if (!waiting && message && !isNotice(message)) {
        waiting = { kind: "waiting", ...(id !== undefined && { promptID: id }), ...(created !== undefined && { promptCreated: created }) }
      }
      continue
    }
    if (role !== "assistant") continue
    if (options.since !== undefined && (message?.info?.time?.created ?? 0) < options.since) break
    const error = message?.info?.error
    const turn: AssistantTurn = error === undefined || error === null || (options.ignoreAborts && isAbortError(error))
      ? { kind: "answered" }
      : { kind: "errored", error: describeSessionError(error) }
    return waiting ? { ...waiting, behind: turn } : turn
  }
  return waiting
}

/** The error the session's last assistant turn ended on, past any notices; with `ignoreAborts`, none for an abort. */
export function getStoppedSessionError(
  messages: readonly SessionMessage[],
  options: { readonly ignoreAborts?: boolean } = {},
): string | undefined {
  const turn = readLastTurn(messages, options)
  return turn?.kind === "errored" ? turn.error : undefined
}
