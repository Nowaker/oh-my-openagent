import { createNoticeTextPart } from "../../shared/internal-initiator-marker"
import { formatBackgroundNotice, type NoticeMark } from "@oh-my-opencode/utils/background-notice"
import { LIST_CALL, recoveryPointerRunID, runWakePromptPart, tasksIn, type RunWakePart } from "./parent-wake-run-notice"

type PendingPart = { readonly notice: string; readonly part: RunWakePart }
type PromptPart = {
  readonly type: "text"
  readonly text: string
  readonly synthetic?: true
  readonly ignored?: true
  readonly metadata?: { readonly omoParentWake?: string; readonly backgroundNotice?: NoticeMark }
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
    const tasks = tasksIn(notice)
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
  const listed = [...entries.values()]
  const tasks = new Set(listed.flatMap((entry) => entry.kind === "run" ? [...entry.taskIDs] : entry.kind === "task" ? [entry.id] : []))
  const runs = listed.flatMap((entry) => entry.kind === "run" ? [entry] : [])
  const lost = runs.flatMap(({ id, taskIDs }) => taskIDs.size === 0 ? [id] : [])
  const list = createNoticeTextPart(formatBackgroundNotice({
    call: LIST_CALL, status: "results you have not acted on yet", from: "none",
    fields: [
      // Not in the text: the history finds a hidden reminder by it.
      ["run", runs.map(({ id }) => id).join(" "), Infinity],
      ["tasks", [...tasks].join(" "), Infinity],
      ["next", tasks.size > 0 ? "read each with background_output(task_id=...)" : undefined],
      ["runs", lost.length > 0 ? `${lost.join(" ")}; look for the background notice that names the run` : undefined, Infinity],
      ["unnamed", listed.some(({ kind }) => kind === "unidentified") ? "a result without an ID; look for its notice in the conversation, this reminder cannot name it" : undefined],
    ],
  }), noReply)
  parts.splice(listIndex, 0, list)
  return parts
}
