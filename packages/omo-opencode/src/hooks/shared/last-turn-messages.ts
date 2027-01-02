import { endedEarly, isCompaction } from "../../features/background-agent/session-stopped-on-error"
import { isRecord, log, normalizeSDKResponse } from "../../shared"
import type { MessageWithInfo } from "../todo-continuation-enforcer/types"

type StepInfo = { readonly role?: string; readonly finish?: unknown; readonly error?: unknown; readonly ended?: unknown; readonly summary?: unknown
  readonly id?: string; readonly time?: { readonly created?: unknown; readonly completed?: unknown } }
type TurnMessage = { readonly info?: StepInfo; readonly parts?: ReadonlyArray<{ readonly type?: string }> }
type HistoryReader = {
  readonly client: { readonly session?: { readonly messages?: (input: {
    readonly path: { readonly id: string }
    readonly query: { readonly directory: string; readonly limit: number }
  }) => Promise<unknown> } }
  readonly directory: string
}

const ABORT_ERROR_NAMES: ReadonlySet<unknown> = new Set(["MessageAbortedError", "AbortError"])

/** Whether an assistant message was aborted or, by the engine's `ended`, is where a person stopped the turn. */
export function wasCutOff(info: StepInfo | undefined): boolean {
  return endedEarly(info) !== undefined || (isRecord(info?.error) && ABORT_ERROR_NAMES.has(info.error.name))
}

/** The causes of an abort nobody asked for: the engine shut down, or its process died and Vibeterm closed the message. */
const LOST_PROCESS_CAUSES: ReadonlySet<unknown> = new Set(["dispose", "killed"])

function lostItsProcess(info: StepInfo): boolean {
  const data = isRecord(info.error) ? info.error.data : undefined
  return endedEarly(info) === undefined && isRecord(data) && LOST_PROCESS_CAUSES.has(data.cause)
}

/**
 * The assistant message that tells whether a session may be prompted to go on. A compaction is no turn, so it is the one
 * before it; but a compaction that was itself cut off stopped the session there, also when a later one has finished. Only
 * one that lost its process, which nobody stopped, no longer counts then.
 */
export function lastTurnMessage<Message extends TurnMessage>(messages: readonly Message[]): Message | undefined {
  let compacted = false
  return messages.findLast((message) => {
    const { info } = message
    if (info?.role !== "assistant") return false
    if (!isCompaction(message)) return true
    if (wasCutOff(info)) return !(compacted && lostItsProcess(info))
    compacted ||= info.finish != null && info.error == null
    return false
  })
}

/**
 * Where a person ended the last turn. `at` is when that step ended: the Stop itself, or for one between two steps the
 * earliest it can have been, because the engine marks the step that had already ended. Without a time it counts as new.
 */
type PersonStop = { readonly messageID?: string; readonly at: number; readonly betweenSteps: boolean }

function personStop(messages: readonly TurnMessage[]): PersonStop | undefined {
  const info = lastTurnMessage(messages)?.info
  if (endedEarly(info) === undefined) return undefined
  const at = info?.time?.completed ?? info?.time?.created
  return { messageID: info?.id, at: typeof at === "number" ? at : Infinity, betweenSteps: info?.ended !== undefined }
}

/**
 * When this process first saw each session's last Stop, which the engine stores without a time between two steps.
 * `undone` once an undo took its message back, `answered` once a person has written since.
 */
const seenStops = new Map<string, { readonly messageID: string; readonly at: number; readonly undone?: true; readonly answered?: true }>()

/** The engine stored this assistant message. */
export function notePersonStop(sessionID: string, info: Pick<StepInfo, "id" | "ended" | "error">): void {
  if (endedEarly(info) === undefined || info.id === undefined || seenStops.get(sessionID)?.messageID === info.id) return
  seenStops.set(sessionID, { messageID: info.id, at: Date.now() })
}

/** The engine deleted this message: an undo that took it back became final. */
export function notePersonStopRemoved(sessionID: string, messageID: string): void {
  const seen = seenStops.get(sessionID)
  if (seen?.messageID === messageID) seenStops.set(sessionID, { ...seen, undone: true })
}

/** A person writes again. The engine tells of their message before it deletes what an undo cut. */
export function notePersonMessage(sessionID: string): void {
  const seen = seenStops.get(sessionID)
  if (seen) seenStops.set(sessionID, { ...seen, answered: true })
}

/**
 * The Stop whose message an undo took back. Any prompt that starts a turn makes the undo final and deletes it, also a
 * notice; it then counts until the person writes again.
 */
function undoneStopAt(sessionID: string): number | undefined {
  const seen = seenStops.get(sessionID)
  return seen?.undone && !seen.answered ? seen.at : undefined
}

export function forgetPersonStop(sessionID: string): void {
  seenStops.delete(sessionID)
}

/** When a person stopped the session, if its last turn ended so or they undid that turn. */
export function personStoppedAt(sessionID: string, messages: readonly TurnMessage[]): number | undefined {
  const undoneAt = undoneStopAt(sessionID)
  if (undoneAt !== undefined) return undoneAt
  const stop = personStop(messages)
  const seen = seenStops.get(sessionID)
  return stop?.betweenSteps && seen && seen.messageID === stop.messageID ? Math.max(stop.at, seen.at) : stop?.at
}

/** Whether a person ended the last turn. Nothing automatic starts the next one then; what is stored meanwhile is read with it. */
export function personEndedLastTurn(sessionID: string, messages: readonly TurnMessage[]): boolean {
  if (personStop(messages) !== undefined) return true
  const undoneAt = undoneStopAt(sessionID)
  const began = lastTurnMessage(messages)?.info?.time?.created
  return undoneAt !== undefined && !(typeof began === "number" && began > undoneAt)
}

/** How many of the newest messages are read to find the last turn: more when the first hold none. */
const LAST_TURN_WINDOWS = [20, 100] as const

/**
 * The newest messages of a session, as many as it takes to hold its last turn. Never without a limit: the prompt gate,
 * whose last check asks this, gives it 5 s.
 */
export async function readLastTurnMessages(ctx: HistoryReader, sessionID: string): Promise<MessageWithInfo[] | "unreadable"> {
  try {
    let messages: MessageWithInfo[] = []
    for (const limit of LAST_TURN_WINDOWS) {
      const response = await ctx.client.session?.messages?.({
        path: { id: sessionID },
        query: { directory: ctx.directory, limit },
      })
      if (typeof response === "object" && response !== null && "error" in response && response.error) return "unreadable"
      messages = normalizeSDKResponse(response, [] as MessageWithInfo[], { preferResponseOnMissingData: true })
      if (!Array.isArray(messages)) return "unreadable"
      if (messages.length < limit || lastTurnMessage(messages) !== undefined) break
    }
    return messages
  } catch (error) {
    log("[last-turn] Could not read the last turn", { sessionID, error: String(error) })
    return "unreadable"
  }
}

/**
 * `personEndedLastTurn` for the last check before an automatic prompt is sent: the engine can store the Stop after the
 * session went idle. A history that cannot be read is no proof of one.
 */
export async function personStoppedSession(ctx: HistoryReader, sessionID: string): Promise<boolean> {
  const messages = await readLastTurnMessages(ctx, sessionID)
  return messages !== "unreadable" && personEndedLastTurn(sessionID, messages)
}

/** `personStoppedAt`, read now. */
export async function readPersonStoppedAt(ctx: HistoryReader, sessionID: string): Promise<number | undefined> {
  const messages = await readLastTurnMessages(ctx, sessionID)
  return messages === "unreadable" ? undefined : personStoppedAt(sessionID, messages)
}
