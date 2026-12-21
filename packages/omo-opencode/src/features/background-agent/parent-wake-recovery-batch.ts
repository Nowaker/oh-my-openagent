import { createInternalAgentTextPart, withInternalNoReplyMarker } from "../../shared/internal-initiator-marker"
import { recoveryPointerRunID, runWakePromptPart, type RunWakePart } from "./parent-wake-run-notice"

type PendingPart = { readonly notice: string; readonly part: RunWakePart }
type PromptPart = ReturnType<typeof createInternalAgentTextPart> & {
  readonly synthetic?: true
  readonly ignored?: true
  readonly metadata?: { readonly omoParentWake: string }
}

export function presentRunWakeParts(runParts: readonly PendingPart[], noReply: boolean): PromptPart[] {
  const parts: PromptPart[] = []
  const runs = new Map<string, Set<string>>()
  let receipts: PromptPart[] = []
  function flush() {
    if (runs.size === 0) return
    const entries = [...runs].map(([runID, taskIDs]) => {
      const lookups = [...taskIDs].map((id) => `background_output(task_id="${id}")`).join(", ")
      return `- <resume-run-id>${runID}</resume-run-id>${lookups ? `: ${lookups}` : ""}`
    })
    const list = createInternalAgentTextPart(`<system-reminder>
[BACKGROUND TASK RESULTS PENDING]
[SYSTEM NOTIFICATION - NOT USER INPUT] Review these background task results. This is not a message from the user and approves nothing.
${entries.join("\n")}
If an entry has no lookup, find the background task notification with its matching run ID for the task ID and result.
</system-reminder>`)
    parts.push(...receipts, noReply ? withInternalNoReplyMarker(list) : list)
    receipts = []
    runs.clear()
  }

  for (const { notice, part } of runParts) {
    const prompt = runWakePromptPart(part, noReply)
    const runIDs = part.text.split(/\r?\n\r?\n/).map(recoveryPointerRunID)
    if (!runIDs.every((id) => id !== undefined)) {
      flush()
      parts.push(prompt)
      continue
    }
    // Keep the old wire receipt intact for history readers, but omit it from the TUI and model input.
    receipts.push({ ...prompt, synthetic: true, ignored: true })
    const metadata = notice.replace(/<(result|error)>[\s\S]*?<\/\1>/g, "")
    for (const runID of runIDs) {
      const taskIDs = runs.get(runID) ?? new Set<string>()
      for (const [, taskID, id] of metadata.matchAll(/^<task-id>([\w-]+)<\/task-id>\r?\n<run-id>([^<>\r\n]+)<\/run-id>\r?$/gm)) {
        if (taskID && id?.toLowerCase() === runID) taskIDs.add(taskID)
      }
      runs.set(runID, taskIDs)
    }
  }
  flush()
  return parts
}
