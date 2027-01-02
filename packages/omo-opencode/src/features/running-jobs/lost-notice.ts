import { formatBackgroundNotice, groupBody, noticeField, quotedNotice } from "@oh-my-opencode/utils/background-notice"
import type { RunningJob } from "./types"

const UNWRITTEN_NOTICE =
  "A background task finished just before the process ended, before its notice was written. Its child session keeps its result: read the child session of this one that finished last."

const SENT_AGAIN = "sent again, the notices below may not have reached a turn of yours"
/** The wrapper of a replay in the form used before, whatever its preamble said then. */
const OLD_WRAPPER = /^(?:<system-reminder>\n\[BACKGROUND NOTICE UNDELIVERED\]\n[^\n]*\n<\/system-reminder>\n)+/

/** What a notice to send again says. One replayed before, and still owed at the next restart, gives the notices it held. */
function owedNotices(notice: string): string[] {
  const bare = notice.replace(OLD_WRAPPER, "")
  return noticeField(bare, "status") === SENT_AGAIN ? bare.split(/^--- notice \d+ of \d+ ---$/m).slice(1) : [quotedNotice(bare)]
}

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

function adviceOf(job: RunningJob): string {
  if (job.kind === "task") {
    return job.childSessionId
      ? "Its child session keeps everything it did so far. If the work is still needed, resume it with:"
      : "It never started. If the work is still needed, start it with:"
  }
  if (job.kind === "monitor") return "If you still need the watch, start it again with:"
  if (job.unchecked) return "It may still run. Look for its process and at its output so far before you run it again."
  return "Check what it already did before you run it again with:"
}

const CALLS = { task: "background_task", monitor: "vibeterm_monitor_event", bash: "vibeterm_bash_exit" } as const

/** One notice per lost job, in the form every background notice has (`utils/background-notice`). */
export function formatLostJobNotice(job: RunningJob, now: number = Date.now()): string {
  if (job.kind === "wake") {
    const notices = (job.notifications && job.notifications.length > 0 ? job.notifications : [UNWRITTEN_NOTICE]).flatMap(owedNotices)
    return formatBackgroundNotice({
      call: "background_reminder", status: SENT_AGAIN, from: "none",
      fields: [["why", "the OpenCode process of this session ended: a tab restart, a crash or an exit"],
        ["seen", "a turn cut off by that may already show one of them in your history"]],
      body: groupBody(notices.map((text, index) => ({ id: `notice ${index + 1} of ${notices.length}`, text }))),
    })
  }
  return formatBackgroundNotice({
    call: CALLS[job.kind], from: "none",
    status: job.unchecked ? "not known, it could not be checked whether it still runs" : `lost${age(job.startedAt, now)}, nothing runs it now`,
    fields: [
      ["why", `the OpenCode process that ran it ended: a tab restart, a crash or an exit${job.unchecked ? "; the command's record cannot be read" : ""}`],
      ["id", job.id], ["session", job.childSessionId],
      [job.kind === "bash" ? "command" : job.kind, job.kind === "bash" ? job.command : job.description],
      ["output_so_far", job.outputPath, Infinity],
    ],
    body: job.unchecked ? adviceOf(job) : `${adviceOf(job)}\n\n${resumeCallFor(job)}`,
  })
}
