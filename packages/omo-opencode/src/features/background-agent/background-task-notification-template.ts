import { formatBackgroundNotice, groupBody, isBackgroundNotice, noticeBody, noticeField, noticeJobs, type NoticeField } from "@oh-my-opencode/utils/background-notice"
import { isSameModel } from "../../shared/answer-model"
import { type EndedEarly, endedEarlyNote } from "./session-stopped-on-error"
import type { BackgroundTaskAttempt, BackgroundTaskStatus, MediaAnalysis } from "./types"

export type BackgroundTaskNotificationStatus = "COMPLETED" | "CANCELLED" | "INTERRUPTED" | "ERROR"

export interface BackgroundTaskNotificationTask {
  id: string
  runId?: string
  sessionId?: string
  description: string
  status: BackgroundTaskStatus
  error?: string
  attempts?: BackgroundTaskAttempt[]
  /** What to say of todos the child left open when it ended its turn. */
  openTodosNote?: string
  stoppedByPerson?: true
  analysis?: MediaAnalysis
}

/** The child's final answer, already cut to the notification cap. */
export interface BackgroundTaskNotificationResult {
  text: string
  truncated: boolean
  /** The model that wrote it, by its own record. */
  answeredBy?: string
  /** A person ended the child's turn before its answer, so the text may be incomplete. */
  ended?: EndedEarly
}

export interface BackgroundTaskNotificationUsage {
  toolCalls?: number
}

function formatAttemptModel(attempt: BackgroundTaskAttempt): string {
  if (attempt.providerId && attempt.modelId) {
    return `${attempt.providerId}/${attempt.modelId}`
  }

  if (attempt.modelId) {
    return attempt.modelId
  }

  if (attempt.providerId) {
    return attempt.providerId
  }

  return "unknown-model"
}

/** Every attempt on one line; only for a task that needed more than one. */
function attemptsOf(task: BackgroundTaskNotificationTask): string | undefined {
  if (!task.attempts || task.attempts.length <= 1) return undefined
  return task.attempts.map((attempt) => {
    const error = attempt.status !== "completed" && attempt.error ? ` (${attempt.error})` : ""
    return `${attempt.attemptNumber} ${attempt.status} on ${formatAttemptModel(attempt)} in ${attempt.sessionId ?? "an unknown session"}${error}`
  }).join("; ")
}

/** What a notice says of the parent's other unsettled tasks. */
export interface OpenSiblings {
  /** Whether there are none. */
  readonly allComplete: boolean
  /** Those at work or still queued. */
  readonly remainingCount: number
  /** Those that count as running, although nothing shows that their session is at work. */
  readonly unconfirmed?: readonly { readonly id: string; readonly description: string }[]
}

export interface BackgroundTaskNotificationInput extends OpenSiblings {
  task: BackgroundTaskNotificationTask
  duration: string
  statusText: BackgroundTaskNotificationStatus
  result?: BackgroundTaskNotificationResult
  usage?: BackgroundTaskNotificationUsage
  /** How many prompts the child answered in this run; the result is its answer to the last. */
  answeredPrompts?: number
  /** A fan-out member: its notice is delivered with the rest of its group, not on its own. */
  grouped?: boolean
}

const MAX_NAMED_TODOS = 5
const MAX_TODO_LENGTH = 200

/** What a notice says of the todos a child left open, given in the child's words. */
export function openTodosNote(todos: readonly string[] | "unreadable"): string {
  if (todos === "unreadable") {
    return "The child ended its turn, and nothing set it going again. The todo list could not be read, so some of it may still be open: check that its result is complete."
  }
  const named = todos.slice(0, MAX_NAMED_TODOS).map((todo) => {
    const line = todo.replace(/\s+/g, " ").trim()
    return `"${line.length > MAX_TODO_LENGTH ? `${line.slice(0, MAX_TODO_LENGTH - 1)}…` : line}"`
  })
  const more = todos.length > MAX_NAMED_TODOS ? ` and ${todos.length - MAX_NAMED_TODOS} more` : ""
  return `The child ended its turn with ${todos.length} open todo${todos.length === 1 ? "" : "s"}, and nothing set it going again: ${named.join(", ")}${more}. It may have finished without ticking them off, or something is missing: compare them with its result.`
}

const SHOWN_STATUS: Record<BackgroundTaskNotificationStatus, string> = {
  COMPLETED: "completed", CANCELLED: "cancelled", INTERRUPTED: "interrupted", ERROR: "failed",
}

const MAX_NOTE_LENGTH = 1500

/** Who looked, for `look_at`: the model that answered, and the one that was asked when that is another or none answered. */
function modelFields(analysis: MediaAnalysis | undefined, answeredBy: string | undefined): NoticeField[] {
  if (!analysis) return []
  return [["model", answeredBy], ["asked", answeredBy && isSameModel(answeredBy, analysis.asked) ? undefined : analysis.asked]]
}

const answeredFields = (answered: number, { of, missing }: Pick<MediaAnalysis, "of" | "missing">): NoticeField[] =>
  [["answered", `${answered} of ${of} models`], ["not_asked", missing.join("; "), MAX_NOTE_LENGTH]]

/** The line above a look's report names its model. */
const memberName = (id: string, model: string | undefined): string => (model ? `${id}, ${model}` : id)

/** What a notice says of one task besides its status. `run` is only for OMO (`utils/background-notice`). */
function taskFields({ task, duration, result, usage, answeredPrompts = 0 }: BackgroundTaskNotificationInput): NoticeField[] {
  const readAll = `background_output(task_id="${task.id}", full_session=true)`
  return [
    ...modelFields(task.analysis, result?.answeredBy),
    ["took", usage?.toolCalls === undefined || task.analysis ? duration : `${duration}, ${usage.toolCalls} tool calls`],
    ["id", task.id],
    ["run", task.runId],
    ["session", task.sessionId],
    ["task", task.description || task.id],
    ["error", task.error, MAX_NOTE_LENGTH],
    ["attempts", attemptsOf(task), MAX_NOTE_LENGTH],
    ["answered", result?.text && answeredPrompts > 1 ? `${answeredPrompts} prompts, below is only the last answer; ${readAll} has the others` : undefined],
    ["cut", result?.truncated ? `the end of the result is missing below; background_output(task_id="${task.id}") reads all of it` : undefined],
    ["ended_early", result?.ended && endedEarlyNote(result.ended), MAX_NOTE_LENGTH],
    ["open_todos", task.openTodosNote, MAX_NOTE_LENGTH],
    ["next", task.stoppedByPerson && LEAVE],
  ]
}

const MAX_NAMED_SIBLINGS = 5

/** What else the parent has open, and the flag that nothing is, which only OMO reads. */
function remainingFields({ allComplete, remainingCount, unconfirmed = [] }: OpenSiblings): NoticeField[] {
  if (allComplete) return [["all_done", true]]
  const named = unconfirmed.slice(0, MAX_NAMED_SIBLINGS).map(({ id, description }) => `${id} (${description})`)
  const more = unconfirmed.length > MAX_NAMED_SIBLINGS ? ` and ${unconfirmed.length - MAX_NAMED_SIBLINGS} more` : ""
  return [
    ["still_running", remainingCount > 0 ? `${remainingCount} other task${remainingCount === 1 ? "" : "s"}, at work or queued; each reports on its own, do not poll` : undefined],
    ["still_open", named.length > 0
      ? `${named.join(", ")}${more}; not confirmed to be working, a report may still come; background_output(task_id=..., full_session=true) shows what such a task has so far`
      : undefined, MAX_NOTE_LENGTH],
  ]
}

/** Whether the parent has to decide about a failed task; not when a person ended it, which its notice says to respect. */
function needsDecision({ statusText, result, task }: BackgroundTaskNotificationInput): boolean {
  return statusText !== "COMPLETED" && !result?.ended && !task.stoppedByPerson
}

const DECIDE = "decide whether to retry it, cancel related tasks or go on"
const LEAVE = "do not start it again unless the user asks for it"

export interface OldTaskResult {
  readonly taskId: string
  readonly runId: string
  readonly sessionId?: string
  readonly title: string
  /** When it was last heard of, in ms. */
  readonly at?: number
}

export const OLD_RESULTS_LIST_LINE = "These background tasks ended over a day ago, and you may not have seen their results. Read the ones you still need; nothing is required for the rest."

/** How such a list opens in the form of `utils/background-notice`. */
export const OLD_RESULTS_STATUS = "ended over a day ago, you may not have seen the results"

/** A child session's title without the category and agent OMO adds to it. */
function plainTitle(title: string): string {
  return /^(?:\[[\w-]+\] )?(.*) \(@[^()]+ subagent\)$/.exec(title)?.[1] ?? title
}

/** Results an earlier process left, as one list with an entry per task. The run IDs let recovery settle every run by this one notice. */
export function buildOldResultsNotificationText(results: readonly OldTaskResult[]): string {
  const byTask = Map.groupBy(results, ({ taskId }) => taskId)
  return formatBackgroundNotice({
    call: "background_task", status: OLD_RESULTS_STATUS, from: "none",
    fields: [
      ["next", "read the ones you still need with background_output(task_id=..., full_session=true); the rest need nothing"],
      ["tasks", [...byTask].map(([taskId, runs]): NoticeField[] => {
        const latest = runs.reduce((left, right) => (right.at ?? 0) >= (left.at ?? 0) ? right : left)
        return [
          ["id", taskId],
          ["run", runs.map(({ runId }) => runId).join(" "), Infinity],
          ["session", latest.sessionId],
          ["task", plainTitle(latest.title)],
          ["last_active", latest.at ? `${new Date(latest.at).toISOString().slice(0, 16)}Z` : undefined],
        ]
      })],
    ],
  })
}

const TASK_FIELDS = /^<task-id>([\w-]+)<\/task-id>\r?\n<run-id>([^<>\r\n]+)<\/run-id>\r?\n(?:<session-id>([^<>\r\n]+)<\/session-id>\r?\n)?(?:<status>[^\r\n]*\r?\n)?<summary>(.*)<\/summary>/gm

/** The tasks a stored notice names, for a run whose own record is gone. */
export function tasksInNotice(notice: string): OldTaskResult[] {
  if (isBackgroundNotice(notice)) {
    return noticeJobs(notice).flatMap(({ id, runs, fields }) => runs.map((runId) => ({ taskId: id, runId,
      ...(fields.session ? { sessionId: fields.session } : {}), title: fields.task ?? id })))
  }
  return [...notice.replace(/<(result|error)>[\s\S]*?<\/\1>/g, "").matchAll(TASK_FIELDS)].flatMap(([, taskId, runId, sessionId, summary]) =>
    taskId && runId && summary !== undefined ? [{ taskId, runId: runId.toLowerCase(), ...(sessionId ? { sessionId } : {}), title: summary }] : [])
}

/** One notice per finished background task: its facts in the head, the child's final answer below. */
export function buildBackgroundTaskNotificationText(input: BackgroundTaskNotificationInput): string {
  const { statusText, result, grouped } = input
  return formatBackgroundNotice({
    call: "background_task", status: SHOWN_STATUS[statusText], from: "subagent",
    fields: [
      ...taskFields(input),
      ...(grouped ? [["group", "reported with the rest of its fan-out"] as const] : remainingFields(input)),
      ["next", needsDecision(input) ? DECIDE : undefined],
    ],
    body: result?.text,
  })
}

/**
 * One notice for a whole fan-out group: one entry per member in finishing order, and each result below under its task's
 * ID. The status counts how the members ended, so the wake still reads as a failure when one failed. `siblings` is what
 * else the parent has open as the group is released.
 */
export function buildTaskGroupNotificationText(
  members: readonly BackgroundTaskNotificationInput[],
  siblings: OpenSiblings = members[members.length - 1] ?? { allComplete: true, remainingCount: 0 },
): string {
  const analysis = members.find(({ task }) => task.analysis)?.task.analysis
  return formatBackgroundNotice({
    call: "background_task", status: tally(members.map(({ statusText }) => SHOWN_STATUS[statusText])), from: "subagent",
    fields: [
      ...(analysis ? answeredFields(members.filter(({ statusText }) => statusText === "COMPLETED").length, analysis) : []),
      ...remainingFields(siblings),
      ["next", members.some(needsDecision) ? "decide about each task that did not complete and has no `next` of its own: retry it, cancel related tasks or go on" : undefined],
      ["tasks", members.map((member): NoticeField[] => [["status", SHOWN_STATUS[member.statusText]], ...taskFields(member)])],
    ],
    body: groupBody(members.map(({ task, result }) => ({ id: memberName(task.id, task.analysis && result?.answeredBy), text: result?.text ?? "" }))),
  })
}

/** How many ended in which way, as `1 completed, 1 failed`. */
function tally(statuses: readonly string[]): string {
  return [...Map.groupBy(statuses, (status) => status)].map(([status, { length }]) => `${length} ${status}`).join(", ")
}

/** What a notice about one task says beside the task, or that the notice of a group says once for all of them. */
const NOT_OF_THE_TASK: ReadonlySet<string> = new Set(["call", "all_done", "next", "note"])

/** The looks of one `look_at` call that an earlier process left, each with its own notice, as the one notice the call promised. */
export function mergeAnalysisNotices(notices: readonly string[], analysis: Pick<MediaAnalysis, "of" | "missing">): string {
  const members = notices.flatMap((notice) => noticeJobs(notice).map(({ id, fields }) => ({ id, fields, text: noticeBody(notice) })))
  const statuses = notices.map((notice) => noticeField(notice, "status") ?? "")
  const answered = statuses.filter((status) => status === SHOWN_STATUS.COMPLETED).length
  // As in `needsDecision`, read from what the notices say.
  const undecided = notices.some((notice) => noticeField(notice, "status") !== SHOWN_STATUS.COMPLETED &&
    noticeField(notice, "ended_early") === undefined && noticeField(notice, "next") !== LEAVE)
  return formatBackgroundNotice({
    call: "background_task", status: tally(statuses), from: "subagent",
    fields: [
      ...answeredFields(answered, analysis),
      ["all_done", true],
      ["next", undecided ? DECIDE : undefined],
      ["tasks", members.map(({ fields }) => Object.entries(fields).filter(([key]) => !NOT_OF_THE_TASK.has(key))
        .map(([key, value]): NoticeField => [key, value, MAX_NOTE_LENGTH]))],
    ],
    body: groupBody(members.map(({ id, fields, text }) => ({ id: memberName(id, fields.model), text }))),
  })
}
