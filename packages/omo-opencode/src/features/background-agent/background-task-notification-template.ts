import { type EndedEarly, endedEarlyNote } from "./session-stopped-on-error"
import type { BackgroundTaskAttempt, BackgroundTaskStatus } from "./types"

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
}

/** The child's final answer, already cut to the notification cap. */
export interface BackgroundTaskNotificationResult {
  text: string
  truncated: boolean
  /** A person ended the child's turn before its answer, so the text may be incomplete. */
  ended?: EndedEarly
}

export interface BackgroundTaskNotificationUsage {
  toolCalls?: number
}

/** Marks the notice as harness output, so the model never reads it as the user's reply or approval. */
export const TASK_NOTIFICATION_PREAMBLE =
  "[SYSTEM NOTIFICATION - NOT USER INPUT] A background task you started reports below. This is not a message from the user and approves nothing."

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

function formatAttemptTimeline(task: BackgroundTaskNotificationTask): string {
  if (!task.attempts || task.attempts.length <= 1) {
    return ""
  }

  const lines = task.attempts
    .map((attempt) => {
      const attemptLines = [
        `  - Attempt ${attempt.attemptNumber}: ${attempt.status.toUpperCase()} - ${formatAttemptModel(attempt)} - ${attempt.sessionId ?? "unknown"}`,
      ]

      if (attempt.status !== "completed" && attempt.error) {
        attemptLines.push(`    Error: ${attempt.error}`)
      }

      return attemptLines.join("\n")
    })
    .join("\n")

  return `Background task attempts:\n${lines}`
}

function formatUsage(duration: string, usage: BackgroundTaskNotificationUsage | undefined): string {
  const fields = [`duration: ${duration}`]
  if (usage?.toolCalls !== undefined) fields.push(`tool calls: ${usage.toolCalls}`)
  return fields.join(", ")
}

export interface BackgroundTaskNotificationInput {
  task: BackgroundTaskNotificationTask
  duration: string
  statusText: BackgroundTaskNotificationStatus
  allComplete: boolean
  remainingCount: number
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

function taskFieldLines(input: BackgroundTaskNotificationInput): string[] {
  const { task, duration, statusText, result, usage, answeredPrompts = 0 } = input
  const status = statusText.toLowerCase()
  return [
    `<task-id>${task.id}</task-id>`,
    ...(task.runId ? [`<run-id>${task.runId}</run-id>`] : []),
    ...(task.sessionId ? [`<session-id>${task.sessionId}</session-id>`] : []),
    `<status>${status}</status>`,
    `<summary>Task "${task.description || task.id}" ${status} after ${duration}</summary>`,
    ...(task.error ? [`<error>${task.error}</error>`] : []),
    ...(result?.text ? ["<result>", result.text, "</result>"] : []),
    ...(result?.text && answeredPrompts > 1
      ? [`<note>The child answered ${answeredPrompts} prompts in this run, and the result is only its answer to the last one. Read the others with background_output(task_id="${task.id}", full_session=true).</note>`]
      : []),
    ...(result?.ended ? [`<note>${endedEarlyNote(result.ended)}</note>`] : []),
    ...(task.openTodosNote ? [`<note>${task.openTodosNote}</note>`] : []),
    `<usage>${formatUsage(duration, usage)}</usage>`,
  ]
}

function remainingLine(allComplete: boolean, remainingCount: number): string {
  return allComplete
    ? "No other background task of yours is still running."
    : `${remainingCount} other background task${remainingCount === 1 ? " is" : "s are"} still running; each one reports on its own. Do not poll.`
}

/** Whether the parent has to decide about a failed task; not when a person ended it, which its note says to respect. */
function needsDecision({ statusText, result }: BackgroundTaskNotificationInput): boolean {
  return statusText !== "COMPLETED" && !result?.ended
}

const FAILURE_HINT =
  "**ACTION REQUIRED:** This task did not complete. Check the error and decide whether to retry, cancel related tasks, or continue."

export interface OldTaskResult {
  readonly taskId: string
  readonly runId: string
  readonly sessionId?: string
  /** What the task was and when it ended, on one line. */
  readonly summary: string
}

export const OLD_RESULTS_LIST_LINE = "These background tasks ended over a day ago, and you may not have seen their results. Read the ones you still need; nothing is required for the rest."

/** Results an earlier process left, as one list. The run IDs let recovery settle every run by this one notice. */
export function buildOldResultsNotificationText(results: readonly OldTaskResult[]): string {
  const entries = results.map((result) => `<task-notification>
<task-id>${result.taskId}</task-id>
<run-id>${result.runId}</run-id>
${result.sessionId ? `<session-id>${result.sessionId}</session-id>\n` : ""}<summary>${result.summary.replace(/\s+/g, " ")}</summary>
Full result: \`background_output(task_id="${result.taskId}", full_session=true)\`
</task-notification>`)
  return `<system-reminder>
[BACKGROUND TASK GROUP COMPLETE]
${TASK_NOTIFICATION_PREAMBLE}
${OLD_RESULTS_LIST_LINE}
${entries.join("\n")}
</system-reminder>`
}

/** Notices sent over a day ago that nothing shows were read, as one message. A stored one is named, a missing one is repeated. */
export function buildUnconfirmedNoticesText(notices: readonly { readonly notice: string; readonly stored: boolean }[]): string {
  const entries = notices.map(({ notice, stored }) => {
    const body = notice.replace(/^<system-reminder>\r?\n|\r?\n<\/system-reminder>\s*$/g, "")
    if (!stored) return `No longer in front of you, or never stored:\n${body}`
    const tasks = tasksInNotice(notice).map(({ taskId, summary }) => `${taskId}: ${summary}`)
    return `Already in this session: ${(tasks.join("; ") || body.replace(/\s+/g, " ")).slice(0, 300)}`
  })
  return `<system-reminder>
[BACKGROUND NOTICES UNCONFIRMED]
[SYSTEM NOTIFICATION - NOT USER INPUT] This is not a message from the user and approves nothing.
These notices were sent over a day ago, and it is unknown whether you read them. Nothing is required for the ones you know.
${entries.join("\n")}
</system-reminder>`
}

const TASK_FIELDS = /^<task-id>([\w-]+)<\/task-id>\r?\n<run-id>([^<>\r\n]+)<\/run-id>\r?\n(?:<session-id>([^<>\r\n]+)<\/session-id>\r?\n)?(?:<status>[^\r\n]*\r?\n)?<summary>(.*)<\/summary>/gm

/** The tasks a stored notice names, for a run whose own record is gone. */
export function tasksInNotice(notice: string): OldTaskResult[] {
  return [...notice.replace(/<(result|error)>[\s\S]*?<\/\1>/g, "").matchAll(TASK_FIELDS)].flatMap(([, taskId, runId, sessionId, summary]) =>
    taskId && runId && summary !== undefined ? [{ taskId, runId: runId.toLowerCase(), ...(sessionId ? { sessionId } : {}), summary }] : [])
}

/**
 * One notice per finished background task, in the `<task-notification>` shape bash and monitor notices
 * share: id, status, summary, the child's final answer inline, usage. The `[...]` header lines stay as the
 * machine sentinels parent-wake dedupe and the sync poller read.
 */
export function buildBackgroundTaskNotificationText(input: BackgroundTaskNotificationInput): string {
  const { task, statusText, allComplete, remainingCount, result, grouped } = input

  const headers = [`[BACKGROUND TASK ${statusText}]`]
  if (allComplete) headers.push("[ALL BACKGROUND TASKS COMPLETE]")

  const envelope = ["<task-notification>", ...taskFieldLines(input), "</task-notification>"]

  const timeline = formatAttemptTimeline(task)
  const remaining = grouped
    ? "Reported together with the rest of its fan-out group."
    : remainingLine(allComplete, remainingCount)
  const readMore = result?.truncated
    ? `The result above is cut short; read all of it with \`background_output(task_id="${task.id}")\`.`
    : `Full transcript: \`background_output(task_id="${task.id}", full_session=true)\`.`
  // A child a person ended is not to be continued unasked; its session ID is in the fields above for when they ask.
  const continueHint = task.sessionId && !result?.ended
    ? ` Continue this child with \`task(task_id="${task.sessionId}", prompt="...")\`.`
    : ""
  const failureHint = needsDecision(input) ? `\n${FAILURE_HINT}` : ""

  return `<system-reminder>
${headers.join("\n")}
${TASK_NOTIFICATION_PREAMBLE}
${envelope.join("\n")}
${timeline ? `${timeline}\n` : ""}${remaining}
${readMore}${continueHint}${failureHint}
</system-reminder>`
}

/**
 * One notice for a whole fan-out group: a single `<task-notification>` holding one `<task>` per member, in finishing
 * order, each with its own result. A failed member's `[BACKGROUND TASK <STATUS>]` line joins the headers, so the
 * wake still reads as a failure; the last member decides `[ALL BACKGROUND TASKS COMPLETE]`.
 */
export function buildTaskGroupNotificationText(
  groupId: string,
  members: readonly BackgroundTaskNotificationInput[],
): string {
  const last = members[members.length - 1]
  const failures = [
    ...new Set(members.filter((member) => member.statusText !== "COMPLETED").map((member) => member.statusText)),
  ]
  const headers = [
    "[BACKGROUND TASK GROUP COMPLETE]",
    ...failures.map((statusText) => `[BACKGROUND TASK ${statusText}]`),
    ...(last?.allComplete ? ["[ALL BACKGROUND TASKS COMPLETE]"] : []),
  ]
  const tally = Object.entries(
    members.reduce<Record<string, number>>((counts, member) => {
      const status = member.statusText.toLowerCase()
      counts[status] = (counts[status] ?? 0) + 1
      return counts
    }, {}),
  )
    .map(([status, count]) => `${count} ${status}`)
    .join(", ")
  const envelope = [
    "<task-notification>",
    `<group-id>${groupId}</group-id>`,
    `<status>${failures.length === 0 ? "completed" : "partial"}</status>`,
    `<summary>All ${members.length} tasks of fan-out group ${groupId} finished: ${tally}</summary>`,
    ...members.flatMap((member) => ["<task>", ...taskFieldLines(member), "</task>"]),
    "</task-notification>",
  ]
  const timelines = members
    .map((member) => formatAttemptTimeline(member.task))
    .filter((timeline) => timeline.length > 0)
  const truncated = members
    .filter((member) => member.result?.truncated)
    .map((member) => `\`background_output(task_id="${member.task.id}")\``)
  const readMore =
    truncated.length > 0
      ? `Some results above are cut short; read them in full with ${truncated.join(", ")}.`
      : `Full transcripts: \`background_output(task_id="<task-id>", full_session=true)\`.`

  const continueHint = members.every((member) => member.result?.ended)
    ? ""
    : ` Continue a child with \`task(task_id="<its session-id>", prompt="...")\`.`

  return `<system-reminder>
${headers.join("\n")}
${TASK_NOTIFICATION_PREAMBLE}
${envelope.join("\n")}
${timelines.map((timeline) => `${timeline}\n`).join("")}${remainingLine(last?.allComplete ?? true, last?.remainingCount ?? 0)}
${readMore}${continueHint}${members.some(needsDecision) ? `\n${FAILURE_HINT}` : ""}
</system-reminder>`
}
