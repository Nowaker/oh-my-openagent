import type { ParentWakeSessionMessage } from "./parent-wake-session-message"
import { isOpenToolCall } from "./session-stopped-on-error"

/** What a rejected permission or a dismissed question leaves on its tool call; rows from before `ended` have only this. */
const PERSON_REFUSED = /The user (?:rejected permission|dismissed this question)/

/** OpenCode reads a step's messages before it stores the step, so one that starts this soon after a notice may not have it. */
const STEP_START_GAP_MS = 2_000

type Part = NonNullable<ParentWakeSessionMessage["parts"]>[number]

const role = (row: ParentWakeSessionMessage) => row.info?.role ?? row.role
const createdAt = (row: ParentWakeSessionMessage | undefined) => row?.info?.time?.created ?? row?.time?.created

/** The step's time when it completed without an error and no person ended the turn at it. */
function cleanStep(row: ParentWakeSessionMessage): { readonly from: number; readonly to: number } | undefined {
  const from = createdAt(row)
  const to = row.info?.time?.completed ?? row.time?.completed
  if (typeof from !== "number" || typeof to !== "number" || !(from <= to)) return undefined
  if ((row.info?.error ?? row.error) != null || row.info?.ended != null) return undefined
  const toolsDone = row.parts?.every(({ type, state }) => type !== "tool" || state?.status === "completed" ||
    (state?.status === "error" && !PERSON_REFUSED.test(String(state.error ?? ""))))
  return toolsDone ? { from, to } : undefined
}

/**
 * Whether the turn that replied to this message went on under a newer one and ended in an answer. OpenCode links each
 * step to the newest message, so one that arrives while a step runs takes the turn over, and no later step names the
 * first message again although the model has it. The newer message must have arrived during the step before, or follow an
 * automatic compaction the turn itself set off; otherwise another turn may have answered it.
 */
export function turnCarriedOnToAnswer(messages: readonly ParentWakeSessionMessage[], messageID: string,
  isAnswerText: (part: Part) => boolean): boolean {
  const replies = messages.filter((row) => role(row) === "assistant" && row.info?.parentID === messageID)
  const last = replies.at(-1)
  if (!last || !replies.every(cleanStep) || !isToolStep(last)) return false
  let step = cleanStep(last)
  let parentID: string | undefined = messageID
  let laterMessage = false
  let compacted = false
  for (const row of messages.slice(messages.indexOf(last) + 1)) {
    if (!step) return false
    if (role(row) === "user") {
      const compaction = row.parts?.find(({ type }) => type === "compaction")
      if (compaction && (compaction.auto !== true || laterMessage)) return false
      const created = createdAt(row)
      if (!compaction && !compacted && !(typeof created === "number" && created <= step.to)) laterMessage = true
      continue
    }
    if (role(row) !== "assistant") continue
    const next = cleanStep(row)
    if (!next) return false
    if (row.info?.summary === true) {
      compacted = true
      continue
    }
    if (row.info?.parentID !== parentID) {
      parentID = row.info?.parentID
      const created = createdAt(messages.find((item) => role(item) === "user" && (item.info?.id ?? item.id) === parentID))
      if (typeof created !== "number" || created < step.from || (created > step.to && !compacted)) return false
    }
    if (!isToolStep(row)) {
      return isAnswer(row, isAnswerText)
    }
    step = next
    laterMessage = false
    compacted = false
  }
  return false
}

/**
 * Whether a later turn answered with this message in its history, whichever message it replied to: the model gets every
 * message stored before a step. `seenAt` is when a read first showed the message as stored (`NoticeSightings`). Only a
 * step that ends its turn counts, because a turn that still runs can fail, and its notice is then owed again. After a
 * compaction the model has a summary instead.
 */
export function wasReadByLaterAnswer(messages: readonly ParentWakeSessionMessage[], messageID: string,
  seenAt: number, isAnswerText: (part: Part) => boolean): boolean {
  const index = messages.findIndex((row) => role(row) === "user" && (row.info?.id ?? row.id) === messageID)
  if (index < 0) return false
  for (const row of messages.slice(index + 1)) {
    if (row.info?.summary === true || (role(row) === "user" && row.parts?.some(({ type }) => type === "compaction"))) return false
    const step = role(row) === "assistant" ? cleanStep(row) : undefined
    if (step && step.from > seenAt + STEP_START_GAP_MS && isAnswer(row, isAnswerText)) return true
  }
  return false
}

function isAnswer(row: ParentWakeSessionMessage, isAnswerText: (part: Part) => boolean): boolean {
  return (row.info?.finish ?? row.finish) === "stop" && row.parts?.some(isAnswerText) === true && !row.parts.some(({ type }) => type === "tool")
}

/** A step the turn goes on from: it ended on its tool calls, or on "stop" with some made, as some providers report it. */
function isToolStep(row: ParentWakeSessionMessage): boolean {
  const finish = row.info?.finish ?? row.finish
  return finish === "tool-calls" || finish === "tool_calls" || (finish === "stop" && row.parts?.some(isOpenToolCall) === true)
}
