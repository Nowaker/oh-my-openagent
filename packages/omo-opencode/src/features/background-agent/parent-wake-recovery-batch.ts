import { createInternalAgentTextPart, withInternalNoReplyMarker } from "../../shared/internal-initiator-marker"
import { isBackgroundNotice, noticeJobs } from "@oh-my-opencode/utils/background-notice"
import { recoveryPointerRunID, runWakePromptPart, type RunWakePart } from "./parent-wake-run-notice"

type PendingPart = { readonly notice: string; readonly part: RunWakePart }
type PromptPart = ReturnType<typeof createInternalAgentTextPart> & {
  readonly synthetic?: true
  readonly ignored?: true
  readonly metadata?: { readonly omoParentWake: string }
}
type RecoveryEntry =
  | { readonly kind: "run"; readonly id: string; readonly taskIDs: Set<string> }
  | { readonly kind: "task"; readonly id: string }
  | { readonly kind: "unidentified" }

// Keyed fallback receipts hash the exact historical payload; changing it loses old admissions.
export const KEYED_FALLBACK_POINTER = `<system-reminder>
[BACKGROUND TASK RESULTS ABOVE]
[SYSTEM NOTIFICATION - NOT USER INPUT] The background task notices above arrived while you were busy and have not been acted on yet. This is not a message from the user and approves nothing.
</system-reminder>`

/** The tasks a notice names, in either form, each with the runs of it the notice reports. */
function tasksOf(notice: string): readonly { readonly id: string; readonly runs: readonly string[] }[] {
  if (isBackgroundNotice(notice)) return noticeJobs(notice)
  return [...notice.replace(/<(result|error)>[\s\S]*?<\/\1>/g, "").matchAll(/^<task-id>([\w-]+)<\/task-id>\r?(?:\n<run-id>([^<>\r\n]+)<\/run-id>\r?)?$/gm)]
    .flatMap(([, id, run]) => id ? [{ id, runs: run ? [run.toLowerCase()] : [] }] : [])
}

export function presentRunWakeParts(runParts: readonly PendingPart[], noReply: boolean): PromptPart[] {
  const parts: PromptPart[] = []
  const entries = new Map<string, RecoveryEntry>()
  let listIndex: number | undefined

  for (const { notice, part } of runParts) {
    const prompt = runWakePromptPart(part, noReply)
    const runIDs = part.text.split(/\r?\n\r?\n/).map(recoveryPointerRunID)
    const isFallback = part.text === KEYED_FALLBACK_POINTER
    if (!isFallback && !runIDs.every((id) => id !== undefined)) {
      parts.push(prompt)
      continue
    }
    // Keep the old wire receipt intact for history readers, but omit it from the TUI and model input.
    parts.push({ ...prompt, synthetic: true, ignored: true })
    listIndex ??= parts.length
    const tasks = tasksOf(notice)
    if (isFallback) {
      for (const { id } of tasks) entries.set(`task:${id}`, { kind: "task", id })
      if (tasks.length === 0) entries.set("unidentified", { kind: "unidentified" })
      continue
    }
    for (const runID of runIDs) {
      if (!runID) continue
      const key = `run:${runID}`
      const entry = entries.get(key)
      const taskIDs = entry?.kind === "run" ? entry.taskIDs : new Set<string>()
      for (const task of tasks) if (task.runs.includes(runID)) taskIDs.add(task.id)
      entries.set(key, { kind: "run", id: runID, taskIDs })
    }
  }
  if (listIndex === undefined) return parts
  const lines = [...entries.values()].map((entry) => {
    switch (entry.kind) {
      case "task": return `- background_output(task_id="${entry.id}")`
      case "unidentified": return "- For results without a task or run ID, look for the original background task notification in the conversation history. If it is unavailable, the reminder alone does not identify the task."
      case "run": {
        const lookups = [...entry.taskIDs].map((id) => `background_output(task_id="${id}")`).join(", ")
        return `- <resume-run-id>${entry.id}</resume-run-id>${lookups ? `: ${lookups}` : ""}`
      }
      default: return entry satisfies never
    }
  })
  if ([...entries.values()].some((entry) => entry.kind === "run" && entry.taskIDs.size === 0)) {
    lines.push("Find the background task notification with the matching run ID for entries without a lookup.")
  }
  const list = createInternalAgentTextPart(`<system-reminder>
[BACKGROUND TASK RESULTS PENDING]
[SYSTEM NOTIFICATION - NOT USER INPUT] Review these background task results. This is not a message from the user and approves nothing.
${lines.join("\n")}
</system-reminder>`)
  parts.splice(listIndex, 0, noReply ? withInternalNoReplyMarker(list) : list)
  return parts
}
