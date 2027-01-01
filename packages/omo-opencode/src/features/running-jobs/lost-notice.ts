import type { RunningJob } from "./types"

export const LOST_NOTIFICATION_PREAMBLE =
  "[SYSTEM NOTIFICATION - NOT USER INPUT] A background job you started was cut off: the opencode process that ran it ended (a tab restart, a crash or an exit) before the job finished, and nothing runs it now. This is not a message from the user and approves nothing."

export const UNCHECKED_NOTIFICATION_PREAMBLE =
  "[SYSTEM NOTIFICATION - NOT USER INPUT] The opencode process that ran a background command of yours ended (a tab restart, a crash or an exit), and whether the command ended with it or still runs could not be checked: its record cannot be read. This is not a message from the user and approves nothing."

export const UNDELIVERED_NOTIFICATION_PREAMBLE =
  "[SYSTEM NOTIFICATION - NOT USER INPUT] The opencode process that ran this session ended (a tab restart, a crash or an exit) before the background notices below reached a turn of yours, so they are delivered again. A turn cut off when it ended may already show one of them in your history. This is not a message from the user and approves nothing."

const UNWRITTEN_NOTICE =
  "A background task finished just before the process ended, before its notice was written. Its child session keeps its result: read the child session of this one that finished last."

const HEADERS: Record<RunningJob["kind"], string> = {
  task: "[BACKGROUND TASK LOST]",
  monitor: "[MONITOR LOST]",
  bash: "[BASH COMMAND LOST]",
  wake: "[BACKGROUND NOTICE UNDELIVERED]",
}

/** The wrapper of an earlier replay, whatever its preamble said then. */
const UNDELIVERED_WRAPPER = /^(?:<system-reminder>\n\[BACKGROUND NOTICE UNDELIVERED\]\n[^\n]*\n<\/system-reminder>\n)+/

function age(startedAt: string, now: number): string {
  const ms = now - Date.parse(startedAt)
  if (!Number.isFinite(ms) || ms < 0) return ""
  const minutes = Math.round(ms / 60_000)
  return minutes < 1 ? " after under a minute" : ` after ${minutes} min`
}

const CONTINUE_PROMPT =
  "Continue from where you left off: your previous run was cut off when its opencode process ended. Finish the task and end with your result."

/** The exact call that resumes the job, with every argument it needs. */
export function resumeCallFor(job: RunningJob): string {
  if (job.kind === "task") {
    if (job.childSessionId) {
      return `task(task_id=${JSON.stringify(job.childSessionId)}, ${job.agent ? `subagent_type=${JSON.stringify(job.agent)}, ` : ""}run_in_background=true, load_skills=[], prompt=${JSON.stringify(CONTINUE_PROMPT)})`
    }
    return `task(description=${JSON.stringify(job.description)}, ${job.agent ? `subagent_type=${JSON.stringify(job.agent)}, ` : ""}run_in_background=true, load_skills=[], prompt=${JSON.stringify(job.prompt ?? job.description)})`
  }
  if (job.kind === "monitor") {
    return `monitor(description=${JSON.stringify(job.description)}, command=${JSON.stringify(job.command ?? "")}${job.timeoutMs !== undefined ? `, timeout_ms=${job.timeoutMs}` : ""})`
  }
  return `bash(command=${JSON.stringify(job.command ?? "")}, description=${JSON.stringify(job.description)}, run_in_background=true)`
}

function summaryOf(job: RunningJob, now: number): string {
  const after = age(job.startedAt, now)
  if (job.kind === "task")
    return `Background task "${job.description}" was lost${after}${job.childSessionId ? "" : ", before it started"}`
  if (job.kind === "monitor") return `Monitor "${job.description}" was lost${after}`
  return job.unchecked ? "Background command could not be checked" : `Background command was lost${after}`
}

function adviceOf(job: RunningJob): string {
  if (job.kind === "task") {
    return job.childSessionId
      ? "Its child session keeps everything it did so far. If the work is still needed, resume it with the call in <resume>."
      : "It never started. If the work is still needed, start it again with the call in <resume>."
  }
  if (job.kind === "monitor") return "If you still need the watch, start it again with the call in <resume>."
  if (job.unchecked) return "It may still run. Look for its process and at its output so far, in the file below, before running it again."
  return "Check what it already did before running it again (its output so far is in the file below); to run it again, use the call in <resume>."
}

/** One notice per lost job, in the `<task-notification>` shape every background notice uses. */
export function formatLostJobNotice(job: RunningJob, now: number = Date.now()): string {
  if (job.kind === "wake") {
    const notices = job.notifications && job.notifications.length > 0 ? job.notifications : [UNWRITTEN_NOTICE]
    return [
      "<system-reminder>",
      HEADERS.wake,
      UNDELIVERED_NOTIFICATION_PREAMBLE,
      "</system-reminder>",
      // One replayed before and still owed at the next restart already has it.
      ...notices.map((notice) => notice.replace(UNDELIVERED_WRAPPER, "")),
    ].join("\n")
  }
  return [
    "<system-reminder>",
    job.unchecked ? "[BASH COMMAND NOT CHECKED]" : HEADERS[job.kind],
    job.unchecked ? UNCHECKED_NOTIFICATION_PREAMBLE : LOST_NOTIFICATION_PREAMBLE,
    "<task-notification>",
    `<task-id>${job.id}</task-id>`,
    ...(job.childSessionId ? [`<session-id>${job.childSessionId}</session-id>`] : []),
    `<status>${job.unchecked ? "unknown" : "lost"}</status>`,
    ...(job.command ? [`<command>${job.command}</command>`] : []),
    `<summary>${summaryOf(job, now)}</summary>`,
    ...(job.unchecked ? [] : [`<resume>${resumeCallFor(job)}</resume>`]),
    "</task-notification>",
    adviceOf(job),
    ...(job.outputPath ? [`Output so far: ${job.outputPath}`] : []),
    "</system-reminder>",
  ].join("\n")
}
