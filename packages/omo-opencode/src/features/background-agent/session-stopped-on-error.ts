import {
  isSyntheticOrInternalUserMessage,
  isTerminalNoReplyUserMessage,
  stripInternalInitiatorMarkers,
} from "../../shared/internal-initiator-marker"
import { isAbortError } from "../../shared/is-abort-error"
import { isRecord } from "../../shared/record-type-guard"

type SessionMessage = {
  info?: {
    id?: string
    parentID?: string
    role?: string
    error?: unknown
    finish?: string
    ended?: unknown
    summary?: unknown
    noReply?: unknown
    time?: { created?: number; completed?: number }
  }
  parts?: ReadonlyArray<{
    type?: string
    text?: string
    ignored?: boolean
    synthetic?: boolean
    metadata?: unknown
    state?: unknown
  }>
}

export type AssistantTurn = { readonly kind: "answered"; readonly ended?: EndedEarly } | { readonly kind: "errored"; readonly error: string }

/**
 * The finish reasons of a step after which the engine goes on with another: the turn is not over. A child paused there
 * and then unpaused is idle and unpaused for a moment before it turns busy again.
 */
const UNFINISHED_STEP_FINISH_REASONS: ReadonlySet<unknown> = new Set(["tool-calls", "unknown"])
const TOOL_CALL_PART_TYPES: ReadonlySet<unknown> = new Set(["tool", "tool_use", "tool-call"])

/**
 * How a person ended a turn before its answer: "reject" for a rejected permission or a dismissed question, "cancel" for
 * a cancel.
 */
export type EndedEarly = "reject" | "cancel"

/** Who the engine names in an abort error when a person pressed ESC or reverted; any other sender may go on with the turn. */
const PERSON_ABORT_REQUESTERS: ReadonlySet<unknown> = new Set(["tui", "tui-revert"])

/**
 * Whether a person ended the turn at this step. The engine stores it as `ended` between two steps, and as `endsTurn` in
 * the abort error of a step that was cut off. An older engine has only the sender there, which leaves a stop through the
 * API unknown, as does an abort whose sender goes on with the turn.
 */
export function endedEarly(info: { readonly ended?: unknown; readonly error?: unknown } | undefined): EndedEarly | undefined {
  const ended = info?.ended
  if (ended === "reject" || ended === "cancel") return ended
  const error = info?.error
  if (!isRecord(error) || error.name !== "MessageAbortedError" || !isRecord(error.data)) return undefined
  return error.data.endsTurn === true || PERSON_ABORT_REQUESTERS.has(error.data.requester) ? "cancel" : undefined
}

/** How a person ended the last turn of these messages, if one did. */
export function lastTurnEndedEarly(
  messages: ReadonlyArray<{
    readonly info?: { readonly role?: string; readonly summary?: unknown; readonly ended?: unknown; readonly error?: unknown }
    readonly parts?: ReadonlyArray<{ readonly type?: string }>
  }>,
): EndedEarly | undefined {
  return endedEarly(messages.findLast((message) => message.info?.role === "assistant" && !isCompaction(message))?.info)
}

/** The same for a task, which knows when a person stopped it, also when the abort in its child names nobody. */
export function taskEndedEarly(
  { stoppedByPerson }: { readonly stoppedByPerson?: true },
  messages: Parameters<typeof lastTurnEndedEarly>[0],
): EndedEarly | undefined {
  return lastTurnEndedEarly(messages) ?? (stoppedByPerson && "cancel")
}

/** What to tell whoever reads the text of a turn that ended early. */
export function endedEarlyNote(ended: EndedEarly): string {
  const how = ended === "reject" ? "they rejected a permission it asked for or dismissed its question" : "they cancelled it"
  return `The child was ended by a person before its answer: ${how}. Any text is what it had written until then and may be incomplete. Do not restart it unless you are asked to.`
}

/** What OMO writes before a child's text: the heads of `background_output`, `task` and `call_omo_agent` results. */
const RESULT_HEADS = [
  /^Task Result\n[\s\S]*?\nSession ID: [^\n]*\n\n---\n\n/,
  /^Task (?:continued and )?completed in [\s\S]*?\n\n---\n\n/,
  /^SUPERVISED TASK STOPPED BEFORE ITS TURN WAS FINISHED\n\n/,
  /^The child \S+ stopped before its turn was finished, so this text may be incomplete\.\n\n/,
]
const FULL_SESSION_HEAD = /^# Full Session Output\n[\s\S]*?\n\n## Messages(?:\n|$)/

/**
 * Whether a tool's output carries that note where OMO writes it: right after the head, or as the last line of a full
 * session's head. A child can quote the note anywhere in its text, for example about a child of its own. Only an answer
 * that opens with the exact sentence cannot be told apart.
 */
export function hasEndedEarlyNote(output: string): boolean {
  const notes = [endedEarlyNote("cancel"), endedEarlyNote("reject")]
  const session = FULL_SESSION_HEAD.exec(output)
  if (session) return notes.some((note) => session[0].trimEnd().endsWith(`\nNote: ${note}\n\n## Messages`))
  const head = RESULT_HEADS.map((pattern) => pattern.exec(output)?.[0]).find((match) => match !== undefined) ?? ""
  return notes.some((note) => output.startsWith(note, head.length))
}

type StepPart = { readonly type?: unknown; readonly metadata?: unknown; readonly state?: unknown }

/**
 * Whether a part is a tool call whose result still has to go back to the model, by the engine's own rule: any call, also
 * one that has run, except one the provider ran itself and one an abort left behind.
 */
export function isOpenToolCall(part: StepPart): boolean {
  if (!TOOL_CALL_PART_TYPES.has(part.type)) return false
  if (isRecord(part.metadata) && part.metadata.providerExecuted === true) return false
  const state = isRecord(part.state) ? part.state : undefined
  return !(state?.status === "error" && isRecord(state.metadata) && state.metadata.interrupted === true)
}

/**
 * Whether an assistant message is a step the turn is not done with: one that ended with a finish reason the engine goes
 * on from, one that ended with any other but made tool calls (some providers report "stop" for those), or one still
 * running, which the engine stores with neither a finish nor a completed time. An errored step is not; its error decides.
 * Neither is one a person ended the turn at: nothing goes on from there.
 */
export function isUnfinishedStep(
  step:
    | {
        readonly info?: { readonly error?: unknown; readonly ended?: unknown; readonly finish?: unknown; readonly time?: unknown }
        readonly parts?: readonly StepPart[]
      }
    | undefined,
): boolean {
  const info = step?.info
  if (info === undefined || (info.error !== undefined && info.error !== null) || endedEarly(info)) return false
  if (info.finish !== undefined && info.finish !== null) {
    return UNFINISHED_STEP_FINISH_REASONS.has(info.finish) || (step?.parts ?? []).some(isOpenToolCall)
  }
  const time = isRecord(info.time) ? info.time : undefined
  return time?.created !== undefined && (time.completed === undefined || time.completed === null)
}

/** A stored prompt the engine has not started. `text` is left out for one OMO or OpenCode wrote itself, such as a retry. */
export type WaitingPrompt = { readonly id?: string; readonly created?: number; readonly text?: string }

/**
 * How a session's last turn stands: answered, ended on an error, on a step that is still running or that the engine
 * goes on from (`unfinished`, with that step's message id), or a prompt after it still waits for its answer. A waiting turn carries
 * the assistant turn behind the prompts, if there is one, and those prompts, newest first.
 */
export type LastTurn =
  | AssistantTurn
  | { readonly kind: "unfinished"; readonly id?: string }
  | { readonly kind: "waiting"; readonly behind?: AssistantTurn; readonly prompts: readonly WaitingPrompt[] }

// A session.error whose session then goes idle with no output is only transient if something
// (runtime-fallback, context-window recovery) re-prompts it. This many consecutive idle polls
// that still end on the errored assistant turn means nothing did. At the 3s poll interval this
// is ~30s, above runtime-fallback's worst-case reserved-session backoff (0.5s + ... + 3s = 10.5s).
export const MIN_ERRORED_IDLE_POLLS = 10

// A prompt stored after the last turn that the engine has not started yet. Starting one takes several database writes,
// each retried for up to 60 s while the writer is starved, and Vibeterm's start queue holds it as a pause. ~5 min at the
// 3s poll interval covers several such retries; past that, nothing is running it.
export const UNANSWERED_PROMPT_IDLE_POLLS = 100

// An answered turn that left todos open. The todo reminder takes them up within seconds, or after its compaction guard of
// one minute, and may never come, because its host can refuse it. ~2 min at the 3s poll interval covers both waits; past
// that, nothing sets the child going again.
export const OPEN_TODOS_IDLE_POLLS = 40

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

function waitingPrompt(message: SessionMessage): WaitingPrompt {
  const id = message.info?.id
  const created = message.info?.time?.created
  const text = (message.parts ?? [])
    .flatMap((part) => (part.type === "text" && !part.synthetic && !part.ignored && part.text ? [part.text] : []))
    .join("\n\n")
  return {
    ...(id !== undefined && { id }),
    ...(created !== undefined && { created }),
    ...(!isSyntheticOrInternalUserMessage(message) && { text: stripInternalInitiatorMarkers(text) }),
  }
}

/**
 * Reads the last assistant turn past any notices and compactions; undefined for a session with no turn yet. A prompt is
 * answered once a reply names it, or a prompt after it, as its parent, which is the engine's own rule; a prompt stored
 * while a turn runs on still waits, although that turn's answer comes after it. A reply without a parent answers what was
 * stored before it, and one whose parent is not among the messages answers none of them.
 *
 * With `since`, an assistant turn created before it belongs to an earlier run and counts as no turn. Prompts in `apart`
 * are runs of their own and hold nothing back.
 */
export function readLastTurn(
  messages: readonly SessionMessage[],
  options: {
    readonly ignoreAborts?: boolean
    readonly since?: number
    readonly apart?: { has(messageID: string): boolean }
  } = {},
): LastTurn | undefined {
  const { since, apart } = options
  const isReply = (message: SessionMessage) => message.info?.role === "assistant" && !isCompaction(message)
  const run = since === undefined
    ? messages
    : messages.slice(messages.findLastIndex((message) => isReply(message) && (message.info?.time?.created ?? 0) < since) + 1)
  const positions = new Map(run.map((message, index) => [message.info?.id, index]))
  let last: SessionMessage | undefined
  let answeredUpTo = -1
  for (const [index, message] of run.entries()) {
    if (!isReply(message)) continue
    last = message
    const parentID = message.info?.parentID
    answeredUpTo = Math.max(answeredUpTo, parentID === undefined ? index : (positions.get(parentID) ?? -1))
  }
  const prompts = run
    .slice(answeredUpTo + 1)
    .filter((message) => message.info?.role === "user" && !isCompaction(message) && !isNotice(message) &&
      !(message.info.id !== undefined && apart?.has(message.info.id)))
    .map(waitingPrompt)
    .reverse()
  if (!last) return prompts.length > 0 ? { kind: "waiting", prompts } : undefined
  const error = last.info?.error
  const ended = endedEarly(last.info)
  const turn: AssistantTurn = ended || error === undefined || error === null || (options.ignoreAborts && isAbortError(error))
    ? { kind: "answered", ...(ended && { ended }) }
    : { kind: "errored", error: describeSessionError(error) }
  if (prompts.length > 0) return { kind: "waiting", behind: turn, prompts }
  return isUnfinishedStep(last) ? { kind: "unfinished", ...(last.info?.id !== undefined && { id: last.info.id }) } : turn
}

/** The message whose answer is the child's last turn, and when it ended; undefined unless that turn is answered and nothing waits. */
export function lastAnswer(
  messages: readonly SessionMessage[],
  options: { readonly apart?: { has(messageID: string): boolean } },
): { readonly id: string; readonly endedAt: Date } | undefined {
  const turn = readLastTurn(messages, { ignoreAborts: true, ...options })
  if (turn?.kind !== "answered" || turn.ended) return undefined
  const info = messages.findLast((message) => message.info?.role === "assistant" && !isCompaction(message))?.info
  const endedAt = info?.time?.completed ?? info?.time?.created
  return info?.id === undefined || endedAt === undefined ? undefined : { id: info.id, endedAt: new Date(endedAt) }
}

/**
 * What a session held before a run was started in it, from its newest messages. By id, because the clock those messages
 * were dated by can be ahead of the one the run is dated by, which sorts the run's own messages before them.
 */
export type EarlierMessages = {
  readonly ids: ReadonlySet<string>
  /** False when the session may hold older messages than these. */
  readonly complete: boolean
}

export function earlierMessages(newest: readonly SessionMessage[], complete: boolean): EarlierMessages {
  return { ids: new Set(newest.flatMap(({ info }) => (info?.id !== undefined ? [info.id] : []))), complete }
}

/** The messages a run added to its session: not an earlier one, nor a reply to an earlier prompt. */
export function messagesOfRun<T extends SessionMessage>(messages: readonly T[], { ids, complete }: EarlierMessages): readonly T[] {
  const isEarlier = (id: string | undefined) => id !== undefined && ids.has(id)
  // What comes before the oldest message known from then is older still.
  const oldest = complete ? -1 : messages.findIndex(({ info }) => isEarlier(info?.id))
  return messages.filter(({ info }, index) => index > oldest && !isEarlier(info?.id) && !isEarlier(info?.parentID))
}

/**
 * How many of a child's newest messages a poll reads: enough for its last turn and the prompts behind it. The background
 * manager's readChildHistory says when it reads all of it.
 */
export const CHILD_HISTORY_WINDOW = 20

/**
 * How long an idle, unpaused child may stay on the same unfinished turn before a foreground wait gives up on it and ends as
 * stopped mid-turn. A child that really stopped there (a rejected permission, ESC between steps) is not resumed, and its
 * partial answer is all there is.
 */
export const UNFINISHED_STEP_IDLE_MS = 60_000

/**
 * How far an idle child has got, for a caller that waits until it stops changing between polls. `mark` changes with a new
 * message and with the newest assistant step going from running to finished; `unfinished` says the turn is not over:
 * its last step is still running or is one the engine goes on from, or a prompt after it still waits for its answer.
 * `ended` says that a person ended it before its answer.
 */
export function idleProgress(messages: readonly SessionMessage[]): {
  readonly mark: string
  readonly unfinished: boolean
  readonly ended?: EndedEarly
} {
  const turn = readLastTurn(messages)
  const newest = `${messages.length}:${messages.at(-1)?.info?.id ?? ""}`
  if (turn?.kind === "waiting") return { mark: `${newest}:waiting`, unfinished: true }
  if (turn?.kind !== "unfinished") {
    return { mark: `${newest}:`, unfinished: false, ...(turn?.kind === "answered" && turn.ended && { ended: turn.ended }) }
  }
  const stepID = turn.id
  const step = messages.find((message) => message.info?.id === stepID)
  return { mark: `${newest}:${step?.info?.finish ?? "running"}`, unfinished: true }
}

/** The error the session's last assistant turn ended on, past any notices; with `ignoreAborts`, none for an abort. */
export function getStoppedSessionError(
  messages: readonly SessionMessage[],
  options: { readonly ignoreAborts?: boolean } = {},
): string | undefined {
  const turn = readLastTurn(messages, options)
  return turn?.kind === "errored" ? turn.error : undefined
}
