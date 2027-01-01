import { createHash } from "node:crypto"
import { isBackgroundNotice, isDeliveredNotice, noticeField, noticeJobs, noticeMark, noticeOfPart, noticeWire, storedNoticeField, type NoticeMark } from "@oh-my-opencode/utils/background-notice"
import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import {
  createInternalAgentTextPart,
  isNoReplyTextPart,
  isSyntheticOrInternalTextPart,
  stripInternalInitiatorMarkers,
  withInternalNoReplyMarker,
} from "../../shared/internal-initiator-marker"
import type { NoticeSightings } from "./notice-sightings"
import type { ParentWakeSessionMessage } from "./parent-wake-session-message"
import { turnCarriedOnToAnswer, wasReadByLaterAnswer } from "./parent-wake-turn-carried-on"

type MessagePart = NonNullable<ParentWakeSessionMessage["parts"]>[number]

export type RunWakePart = {
  readonly key: string
  readonly text: string
  /** What the part's metadata says of a notice in the form of `utils/background-notice`. */
  readonly mark?: NoticeMark
}

export type RunWakeAdmission = "absent" | "conflicting" | "unidentified" | "no-reply" | "reply" | "failed-reply" | "consumed"

const RUN_ID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
const TERMINAL_NOTICE = /^<system-reminder>\r?\n\[BACKGROUND TASK (?:COMPLETED|CANCELLED|INTERRUPTED|ERROR|GROUP COMPLETE)\]\r?\n/
const TERMINAL_RUN_ID = new RegExp(`^<run-id>(${RUN_ID})</run-id>\\r?$`, "gim")
const RECOVERY_HEADER = "[BACKGROUND TASK RESULTS ABOVE]"
const RECOVERY_POINTER = new RegExp(
  `^<system-reminder>\\r?\\n\\[BACKGROUND TASK RESULTS ABOVE\\]\\r?\\n(?:[^<>\\r\\n]+\\r?\\n)*<resume-run-id>(${RUN_ID})</resume-run-id>\\r?\\n</system-reminder>$`,
  "i",
)

/** The `call:` of a notice about a task's result. */
const TASK_CALL = "background_task"

/** The whole notice a stored part holds, in either form, to compare with one in the wake queue or the task store. */
export function storedNotice(part: { readonly text?: string; readonly metadata?: unknown }): string {
  return noticeOfPart(part) ?? stripInternalInitiatorMarkers(part.text ?? "")
}

/** What a notice looks like to the model and the person, and so in the history. */
export function shownNotice(notice: string): string {
  return noticeWire(notice)?.text ?? stripInternalInitiatorMarkers(notice)
}

export function terminalRunIDs(notification: string): readonly string[] {
  if (isBackgroundNotice(notification)) {
    return noticeField(notification, "call") === TASK_CALL ? [...new Set(noticeJobs(notification).flatMap(({ runs }) => runs))] : []
  }
  if (!TERMINAL_NOTICE.test(notification)) return []
  const metadata = notification.replace(/<(result|error)>[\s\S]*?<\/\1>/g, "")
  return [...new Set([...metadata.matchAll(TERMINAL_RUN_ID)].flatMap(([, id]) => id ? [id.toLowerCase()] : []))]
}

export function recoveryPointerRunID(notification: string): string | undefined {
  return RECOVERY_POINTER.exec(stripInternalInitiatorMarkers(notification))?.[1]?.toLowerCase()
}

export function isRunRecoveryPointer(text: string): boolean {
  return text.split(/\r?\n\r?\n/).every(block => recoveryPointerRunID(block) !== undefined)
}

export function isRunWakeNotice(notice: string): boolean {
  return terminalRunIDs(notice).length > 0 || recoveryPointerRunID(notice) !== undefined
}

export function recoveryPointerText(runID: string): string {
  return `<system-reminder>
${RECOVERY_HEADER}
A background task notice above still needs your attention.
<resume-run-id>${runID}</resume-run-id>
</system-reminder>`
}

export function identifyRunWakePart(sessionID: string, notice: string, replyPointer?: string, retry = 0): RunWakePart {
  const fields = [sessionID, notice, replyPointer ?? null]
  const key = createHash("sha256").update(JSON.stringify(retry ? [...fields, retry] : fields)).digest("hex")
  const mark = noticeWire(replyPointer ?? notice)?.mark
  return { key, text: shownNotice(replyPointer ?? notice), ...(mark && { mark }) }
}

export function runWakePromptPart(identity: RunWakePart, noReply: boolean) {
  if (identity.mark) {
    return { type: "text" as const, text: identity.text, metadata: { omoParentWake: identity.key,
      backgroundNotice: { ...identity.mark, ...(noReply && { noReply: true as const }) } } }
  }
  const part = createInternalAgentTextPart(identity.text)
  return { ...(noReply ? withInternalNoReplyMarker(part) : part), metadata: { omoParentWake: identity.key } }
}

/** The tasks a notice names, in either form, each with the runs of it the notice reports. */
export function tasksIn(notice: string): readonly { readonly id: string; readonly runs: readonly string[] }[] {
  if (isBackgroundNotice(notice)) return noticeJobs(notice)
  return [...notice.replace(/<(result|error)>[\s\S]*?<\/\1>/g, "").matchAll(/^<task-id>([\w-]+)<\/task-id>\r?(?:\n<run-id>([^<>\r\n]+)<\/run-id>\r?)?$/gm)]
    .flatMap(([, id, run]) => id ? [{ id, runs: run ? [run.toLowerCase()] : [] }] : [])
}

/** How a stored list from before the short form names a reminder. Nothing writes these lines any more; a change loses those lists. */
const listEntry = {
  run: (runID: string) => `- <resume-run-id>${runID}</resume-run-id>`,
  task: (taskID: string) => `- background_output(task_id="${taskID}")`,
  unnamed: "- For results without a task or run ID, look for the original background task notification in the conversation history. If it is unavailable, the reminder alone does not identify the task.",
}

/** The `call:` of a list in the short form. Its `run` field has every run it stands for, in the part's mark only; the model gets the tasks. */
export const LIST_CALL = "background_reminder"

/** How a list names a reminder: the field and IDs of the short form, and the lines of the one before it. */
type ListedAs = { readonly key: "run" | "tasks" | "unnamed"; readonly ids: readonly string[]; readonly lines: readonly string[] }

/** Whether a part is a list in the short form that names all of these. Like every notice in that form, it needs its mark. */
function isListOf(part: MessagePart, { key, ids }: ListedAs): boolean {
  const named = storedNoticeField(part, "call") === LIST_CALL ? storedNoticeField(part, key)?.split(" ") : undefined
  return named !== undefined && ids.every((id) => named.includes(id))
}

/**
 * Whether the model can see this part of a message. A reminder sent in a batch is hidden, and the batch's visible list
 * has to name it instead: its runs, or the tasks of the notice it stands for. One entry stands for all without either.
 */
export function isShownToModel(part: MessagePart, parts: readonly MessagePart[], notice?: string): boolean {
  if (!part.ignored) return true
  const runIDs = stripInternalInitiatorMarkers(part.text ?? "").split(/\r?\n\r?\n/).map(recoveryPointerRunID)
  const runs = runIDs.flatMap((id) => id ? [id] : [])
  // Without its notice, nothing tells which entry stands for a reminder that names no run.
  if (runs.length < runIDs.length && notice === undefined) return false
  const tasks = tasksIn(notice ?? "").map(({ id }) => id)
  const listed: ListedAs = runs.length === runIDs.length ? { key: "run", ids: runs, lines: runs.map(listEntry.run) }
    : tasks.length > 0 ? { key: "tasks", ids: tasks, lines: tasks.map(listEntry.task) }
    : { key: "unnamed", ids: [], lines: [listEntry.unnamed] }
  return parts.some((other) => {
    if (other === part || other.type !== "text" || other.ignored) return false
    if (isListOf(other, listed)) return true
    const lines = (other.text ?? "").split(/\r?\n/)
    return listed.lines.every((entry) => lines.some((line) => line === entry || line.startsWith(`${entry}:`)))
  })
}

/**
 * Whether a stored text is the one that was sent. Vibeterm's plugin moves a metadata tag that a notice quotes to a line
 * of its own before OpenCode stores the message, which changes the whitespace before the tag and nothing else. Use it
 * only beside a matching key, the hash of the text sent.
 */
export function isTextAsSent(stored: string, sent: string): boolean {
  const joined = (text: string) => text.replace(/\s*\[vibeterm_metadata\]/g, "[vibeterm_metadata]")
  return joined(stored) === joined(sent)
}

/** Without `sightings`, only a reply to the notice or the turn it was in can settle it, no later answer. */
export function storedRunNotice(identity: RunWakePart, messages: readonly ParentWakeSessionMessage[], evidence?: {
  unansweredMessageID?: string
  displacedToolReply?: boolean
  explicitFailure?: boolean
  failedAt?: number
}, notice?: string, sightings?: NoticeSightings): RunWakeAdmission {
  const admitted = new Map<string, {
    readonly noReply: boolean
    readonly partID: string
    answer?: "consumed" | "failed-reply" | "reply"
    explicitFailure?: boolean
    failedAt?: number
  }>()
  // What the text leaves out counts too. A receipt taken over from another process has no mark, but its notice does.
  const head = identity.mark?.head ?? (notice !== undefined && identity.text === shownNotice(notice) ? noticeWire(notice)?.mark.head : undefined)
  let unidentified = false
  let consumed = false
  for (const message of messages) {
    const role = message.info?.role ?? message.role
    const parentID = message.info?.parentID
    const receipt = parentID ? admitted.get(parentID) : undefined
    if (receipt && role === "assistant") {
      const finish = message.info?.finish ?? message.finish
      const error = message.info?.error ?? message.error
      const completed = typeof (message.info?.time?.completed ?? message.time?.completed) === "number"
      const text = message.parts?.some(isTerminalText)
      receipt.explicitFailure = false
      receipt.failedAt = undefined
      if (!completed || finish === "tool-calls" || finish === "tool_calls") {
        receipt.answer = "reply"
      } else if (error != null || finish === "error" || finish === "length" || finish === "content-filter") {
        receipt.answer = "failed-reply"
        const startedAt = message.info?.time?.created ?? message.time?.created
        const completedAt = message.info?.time?.completed ?? message.time?.completed
        receipt.explicitFailure = typeof startedAt === "number" && typeof completedAt === "number" &&
          Number.isFinite(startedAt) && Number.isFinite(completedAt) && startedAt <= completedAt &&
          !message.parts?.some((part) => part.type === "tool" && part.state?.status !== "completed" && part.state?.status !== "error")
        if (error != null && typeof completedAt === "number" && Number.isFinite(completedAt)) receipt.failedAt = completedAt
      } else if (finish === "stop" && text && !message.parts?.some((part) => part.type === "tool")) {
        consumed = true
      } else {
        receipt.answer = (finish === "stop" || finish === "unknown") && message.parts !== undefined && !text
          ? "failed-reply" : "reply"
      }
    }
    const messageID = message.info?.id ?? message.id
    for (const part of message.parts ?? []) {
      const text = part.text
      const payload = role === "user" && typeof text === "string" && isSyntheticOrInternalTextPart(part)
        ? stripInternalInitiatorMarkers(text) : undefined
      if (part.metadata?.omoParentWake === identity.key) {
        if (text === undefined || payload === undefined || !isTextAsSent(payload, identity.text) || (head !== undefined && noticeMark(part)?.head !== head) || !isShownToModel(part, message.parts ?? [], notice) || !messageID || !part.id || admitted.size > 0) return "conflicting"
        admitted.set(messageID, { noReply: isNoReplyTextPart(part), partID: part.id })
      } else if (payload === identity.text && part.metadata?.omoParentWake === undefined) {
        unidentified = true
      }
    }
  }
  if (admitted.size && isRunRecoveryPointer(identity.text)) {
    const id = admitted.keys().next().value
    const admission = messages.find(row => (row.info?.role ?? row.role) === "user" && (row.info?.id ?? row.id) === id)
    const admittedAt = admission?.info?.time?.created ?? admission?.time?.created
    const attempt = messages.filter(row => (row.info?.role ?? row.role) === "assistant" && row.info?.parentID === id)
    if (attempt.length > 0 && (typeof admittedAt !== "number" || !Number.isFinite(admittedAt))) return "reply"
    let lastEnd = typeof admittedAt === "number" ? admittedAt : 0
    for (const row of attempt) {
      const start = row.info?.time?.created ?? row.time?.created
      const end = row.info?.time?.completed ?? row.time?.completed
      if (typeof start !== "number" || typeof end !== "number" || !Number.isFinite(start) || !Number.isFinite(end) ||
        start < lastEnd || start > end || !row.parts?.every(part => {
          if (part.type !== "tool") return true
          const { status, time } = part.state ?? {}
          return (status === "completed" || status === "error") && typeof time?.start === "number" &&
            typeof time.end === "number" && start <= time.start && time.start <= time.end && time.end <= end
        })) return "reply"
      lastEnd = end
    }
    const latest = attempt.at(-1)
    consumed = latest !== undefined && (latest.info?.finish ?? latest.finish) === "stop" &&
      (latest.info?.error ?? latest.error) == null && latest.parts?.some(isTerminalText) === true &&
      !latest.parts.some(part => part.type === "tool")
  }
  const [admissionID, ...others] = admitted.keys()
  const onlyID = others.length === 0 ? admissionID : undefined
  if (consumed || (onlyID !== undefined && turnCarriedOnToAnswer(messages, onlyID, isTerminalText))) return "consumed"
  const onlyAdmission = onlyID === undefined ? undefined : admitted.get(onlyID)
  const displacedToolReply = onlyID !== undefined && onlyAdmission?.answer === "reply" && !onlyAdmission.noReply &&
    toolReplyWasDisplaced(messages, onlyID)
  // A person's message that took the turn over got the answer, so the notice is still owed one.
  if (sightings && onlyID !== undefined && onlyAdmission && !displacedToolReply &&
    wasReadByLaterAnswer(messages, onlyID, sightings.firstSeenAt(identity.key, onlyID, onlyAdmission.partID), isTerminalText)) return "consumed"
  const replies = [...admitted.values()].filter(({ noReply, answer }) => !noReply || answer !== undefined)
  if (evidence) {
    evidence.unansweredMessageID = [...admitted.entries()].findLast(([, row]) => !row.noReply && row.answer === undefined)?.[0]
    evidence.explicitFailure = onlyAdmission?.explicitFailure === true
    evidence.failedAt = onlyAdmission?.failedAt
    evidence.displacedToolReply = displacedToolReply
  }
  if (replies.some(({ answer }) => answer !== "failed-reply")) return "reply"
  if (replies.length > 0) return "failed-reply"
  if (admitted.size > 0) return "no-reply"
  return unidentified ? "unidentified" : "absent"
}

function isTerminalText(part: NonNullable<ParentWakeSessionMessage["parts"]>[number]): boolean {
  return part.type === "text" && typeof part.text === "string" && part.text.trim().length > 0 &&
    (part.ignored == null || part.ignored === false) && !isSyntheticOrInternalTextPart(part)
}

function toolReplyWasDisplaced(messages: readonly ParentWakeSessionMessage[], admissionID: string): boolean {
  const role = (row: ParentWakeSessionMessage) => row.info?.role ?? row.role
  const newer = messages.findLast((row) => role(row) === "user")
  const newerID = newer?.info?.id ?? newer?.id
  const created = newer?.info?.time?.created ?? newer?.time?.created
  if (!newer || !newerID || newerID === admissionID || typeof created !== "number" || !Number.isFinite(created) ||
    !isIndependentInput(newer.parts)) return false

  const completion = (row: ParentWakeSessionMessage) => row.info?.time?.completed ?? row.time?.completed
  const creation = (row: ParentWakeSessionMessage) => row.info?.time?.created ?? row.time?.created
  const newerIndex = messages.lastIndexOf(newer)
  const tail = messages.slice(newerIndex + 1).filter((row) => role(row) === "assistant" && row.info?.parentID === newerID)
  const first = tail[0]
  const started = first?.info?.time?.created ?? first?.time?.created
  if (first === undefined || typeof started !== "number" || !Number.isFinite(started) || started < created) return false
  const startIndex = messages.indexOf(first)
  const linked = messages.filter((row) => role(row) === "assistant" && row.info?.parentID === admissionID)
  if (linked.length === 0 || !linked.every((row) => {
    const finish = row.info?.finish ?? row.finish
    const completed = completion(row)
    const begun = creation(row)
    const tools = row.parts?.filter((part) => part.type === "tool")
    return (finish === "tool-calls" || finish === "tool_calls") && typeof completed === "number" &&
      typeof begun === "number" && Number.isFinite(begun) && begun <= completed &&
      Number.isFinite(completed) && completed < started && (row.info?.error ?? row.error) == null &&
      !row.parts?.some((part) => part.type === "text" && part.text?.trim()) &&
      tools !== undefined && tools.length > 0 && tools.every((part) => {
        const { status, time } = part.state ?? {}
        return (status === "completed" || status === "error") && typeof time?.start === "number" &&
          typeof time.end === "number" && begun <= time.start && time.start <= time.end && time.end <= completed
      })
  })) return false

  const admissionIndex = messages.findIndex((row) => role(row) === "user" && (row.info?.id ?? row.id) === admissionID)
  const final = tail.at(-1)
  const completed = final && completion(final)
  return admissionIndex >= 0 && newerIndex > admissionIndex && linked.every((row) => messages.indexOf(row) > admissionIndex && messages.indexOf(row) < startIndex) &&
    !messages.slice(startIndex).some((row) => role(row) === "assistant" && row.info?.parentID !== newerID) && final !== undefined &&
    tail.every((row) => {
      const begin = creation(row)
      const end = completion(row)
      return typeof begin === "number" && typeof end === "number" && Number.isFinite(end) && started <= begin && begin <= end &&
        row.parts?.every((part) => part.type !== "tool" || part.state?.status === "completed" || part.state?.status === "error")
    }) && !final.parts?.some((part) => part.type === "tool") &&
    typeof completed === "number" && Number.isFinite(completed) && completed >= created &&
    (final.info?.error ?? final.error) == null && (final.info?.finish ?? final.finish) === "stop" &&
    final.parts?.some(isTerminalText) === true
}

function isIndependentInput(parts: ParentWakeSessionMessage["parts"]): boolean {
  if (!parts?.length || parts.some((part) => part.metadata?.omoParentWake !== undefined || noticeMark(part) !== undefined ||
    (typeof part.text === "string" && !isBackgroundNotice(part.text) && isRunWakeNotice(part.text)))) return false
  const visible = parts.filter((part) => part.type === "text" && part.text?.trim() &&
    (part.ignored == null || part.ignored === false) && !isSyntheticOrInternalTextPart(part))
  const [main] = visible
  if (!main) return false
  if (parts.every((part) => !isSyntheticOrInternalTextPart(part) && part.metadata?.vibetermInboxReceipt === undefined)) return true
  if (parts.length !== 2 || visible.length !== 1 || !main.id) return false
  const receipt = parts.find((part) => part !== main)
  const stamp = receipt?.metadata?.vibetermInboxReceipt
  const provenance = inboxProvenance(main)
  if (!provenance) return false
  const { modelText, block, entries } = provenance
  return boundInboxEntries(block, entries) &&
    /^\[vibeterm_metadata\]\r?\n(?:(?!\[\/vibeterm_metadata\]).*\r?\n)*call: vibeterm_prompt_session\r?\n(?:(?!\[\/vibeterm_metadata\]).*\r?\n)*\[\/vibeterm_metadata\]\r?\n\s*\S/.test(modelText) &&
    !!receipt?.id && receipt.id !== main.id && receipt.type === "text" && receipt.text === "" && receipt.synthetic === true && receipt.ignored === true &&
    isPlainRecord(stamp) && stamp.version === 1 && Object.keys(stamp).length === 2 &&
    Array.isArray(stamp.partIds) && stamp.partIds.length === 1 && stamp.partIds[0] === main.id
}

/** What Vibeterm's inbox stored about a message it delivered, when it belongs to this text. */
function inboxProvenance(part: { readonly text?: unknown; readonly metadata?: unknown }) {
  const envelope = isPlainRecord(part.metadata) ? part.metadata.vibeterm : undefined
  if (!isPlainRecord(envelope) || envelope.schema !== 1 || !isPlainRecord(envelope.provenance)) return undefined
  const { modelText, block, entries, displayText } = envelope.provenance
  return typeof modelText === "string" && modelText === part.text && typeof block === "string" &&
    (displayText === undefined || typeof displayText === "string") ? { modelText, block, entries } : undefined
}

/**
 * Whether a message is a notice Vibeterm wrote itself, which nobody asked anything with. A report on a watched session is
 * delivered like a prompt, so `isIndependentInput` counts it as one; but it names the jobs it reports on, and no session
 * that sent it. Several notices delivered as one have a call of their own.
 */
export function isVibetermNotice(part: { readonly text?: unknown; readonly metadata?: unknown }): boolean {
  if (typeof part.text === "string" && isDeliveredNotice({ text: part.text, metadata: part.metadata })) return true
  const block = inboxProvenance(part)?.block
  if (block === undefined) return false
  return /^call: vibeterm_coalesced_notices$/m.test(block) || (/^job_ids?:/m.test(block) && !/^from_session:/m.test(block))
}

function boundInboxEntries(block: string, entries: unknown): boolean {
  const lines = block.split(/\r?\n/)
  if (lines.shift() !== "[vibeterm_metadata]" || lines.pop() !== "[/vibeterm_metadata]" || !Array.isArray(entries)) return false
  type Pair = { key: string; value: string }
  const fields: { key: string; scalar: string; map: Pair[]; records: Pair[][] }[] = []
  for (const line of lines) {
    const top = /^([\w.-]+):[ \t]*(.*?)\s*$/.exec(line)
    if (top) {
      fields.push({ key: top[1], scalar: top[2], map: [], records: [] })
      continue
    }
    const field = fields.at(-1)
    const nested = /^(-[ \t]+|[ \t]+)([\w.-]+):[ \t]*(.*?)\s*$/.exec(line)
    if (!field || field.scalar || !nested) return false
    const pair = { key: nested[2], value: nested[3] }
    if (nested[1].startsWith("-")) field.records.push([pair])
    else (field.records.at(-1) ?? field.map).push(pair)
  }
  const calls = fields.filter(field => field.key === "call")
  if (calls.length !== 1 || calls[0]?.scalar !== "vibeterm_prompt_session") return false
  const parsed = fields.map(({ key, scalar, map, records }) => ({ key, value: records.length
    ? { kind: "records", records } : map.length ? { kind: "map", entries: map } : { kind: "scalar", value: scalar } }))
  const keys = ["key", "value", "kind", "entries", "records"]
  return JSON.stringify(parsed, keys) === JSON.stringify(entries, keys)
}
