import type { ParentWakeSessionMessage } from "./parent-wake-session-message"
import { isOpenToolCall } from "./session-stopped-on-error"

/** What a rejected permission or a dismissed question leaves on its tool call; rows from before `ended` have only this. */
const PERSON_REFUSED = /The user (?:rejected permission|dismissed this question)/

const role = (row: ParentWakeSessionMessage) => row.info?.role ?? row.role
const idOf = (row: ParentWakeSessionMessage) => row.info?.id ?? row.id
const createdAt = (row: ParentWakeSessionMessage | undefined) => row?.info?.time?.created ?? row?.time?.created

const machineOf = (row: ParentWakeSessionMessage | undefined) => row?.info?.vibeterm?.creator?.machineId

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

type IsAnswerText = (part: NonNullable<ParentWakeSessionMessage["parts"]>[number]) => boolean

/**
 * Whether the turn that had this message went on to an answer although a newer message took it over. OpenCode links each
 * step to the newest message, so one that arrives while a step runs takes the turn over, and no later step names the
 * first message again although the model has it.
 *
 * `storedBy` is the latest time this message can have been stored. OpenCode stamps a message before its chat.message
 * hooks run and stores it after them, up to 13 s later in one parent, so a newer message can reach a step before it.
 */
export function turnCarriedOnToAnswer(messages: readonly ParentWakeSessionMessage[], messageID: string, isAnswerText: IsAnswerText, storedBy?: number): boolean {
  const replies = messages.filter((row) => role(row) === "assistant" && row.info?.parentID === messageID)
  const last = replies.at(-1)
  if (last) return replies.every(cleanStep) && isToolStep(last) && goesOnToAnswer(messages, last, isAnswerText)

  // No step names it: it may have arrived while a step ran, together with a newer message that the next step names.
  const at = messages.findIndex((row) => role(row) === "user" && idOf(row) === messageID)
  const arrived = createdAt(messages[at])
  const running = messages.slice(0, Math.max(0, at)).findLast((row) => role(row) === "assistant")
  const span = running && cleanStep(running)
  if (!running || !span || !isToolStep(running) || typeof arrived !== "number" || arrived < span.from || arrived > span.to) return false
  // The next step reads the history after this one ends, so it had what was stored by then.
  if (storedBy === undefined || storedBy > span.to) return false
  // Only a step linked to this message or a newer one proves that the model had it.
  const next = messages.slice(at + 1).find((row) => role(row) === "assistant")
  const linkedAt = messages.findIndex((row) => role(row) === "user" && idOf(row) === next?.info?.parentID)
  const started = createdAt(next)
  const linkedCreated = createdAt(messages[linkedAt])
  // OMO and the engine are one process, so `storedBy` and these times are one clock, but only on one machine.
  if (machineOf(messages[at]) !== machineOf(running) || machineOf(running) !== machineOf(next)) return false
  if (typeof started !== "number" || started < span.to || typeof linkedCreated !== "number" || linkedCreated > started) return false
  return linkedAt >= at && next?.info?.summary !== true && goesOnToAnswer(messages, running, isAnswerText)
}

/**
 * Whether the turn of this tool step ended in an answer. A newer message that takes the turn over must have arrived
 * during the step before, or follow an automatic compaction the turn itself set off; otherwise another turn may have
 * answered it.
 */
function goesOnToAnswer(messages: readonly ParentWakeSessionMessage[], from: ParentWakeSessionMessage, isAnswerText: IsAnswerText): boolean {
  let step = cleanStep(from)
  let parentID = from.info?.parentID
  let laterMessage = false
  let compacted = false
  for (const row of messages.slice(messages.indexOf(from) + 1)) {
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
      const created = createdAt(messages.find((item) => role(item) === "user" && idOf(item) === parentID))
      if (typeof created !== "number" || created < step.from || (created > step.to && !compacted)) return false
    }
    if (!isToolStep(row)) {
      return (row.info?.finish ?? row.finish) === "stop" && row.parts?.some(isAnswerText) === true && !row.parts.some(({ type }) => type === "tool")
    }
    step = next
    laterMessage = false
    compacted = false
  }
  return false
}

/** A step the turn goes on from: it ended on its tool calls, or on "stop" with some made, as some providers report it. */
function isToolStep(row: ParentWakeSessionMessage): boolean {
  const finish = row.info?.finish ?? row.finish
  return finish === "tool-calls" || finish === "tool_calls" || (finish === "stop" && row.parts?.some(isOpenToolCall) === true)
}
