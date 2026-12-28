import type { BackgroundManager } from "../../features/background-agent"
import { formatDuration } from "./time-formatter"

const ABORTED = "Task aborted while it waited for a free slot. Nothing was started."
/** The longest a timer can wait; a longer limit is as good as none. */
const MAX_TIMER_MS = 2 ** 31 - 1

function describeHolders(manager: BackgroundManager, model: string): string {
  const { tasks, others } = manager.listSlotHolders(model)
  return [
    ...tasks.map(
      (task) =>
        `- \`${task.id}\`: ${task.description} (${task.agent})${task.startedAt ? `, running for ${formatDuration(task.startedAt)}` : ""}`,
    ),
    ...(others > 0 ? [`- ${others} held by foreground calls or by tasks that are just starting`] : []),
  ].join("\n")
}

/**
 * Waits for a slot of the model's group on behalf of a foreground call. The wait ends on the call's abort and after
 * `waitMs`. Returns undefined once the slot is held, else what the call answers; then nothing is held or queued.
 */
export async function acquireForegroundSlot(input: {
  readonly manager: BackgroundManager
  readonly model: string
  readonly abort: AbortSignal | undefined
  readonly waitMs: number
}): Promise<string | undefined> {
  const { manager, model, abort, waitMs } = input
  const startedAt = new Date()
  const limit = new AbortController()
  const stop = () => limit.abort()
  const timer = Number.isFinite(waitMs) ? setTimeout(stop, Math.min(waitMs, MAX_TIMER_MS)) : undefined
  abort?.addEventListener("abort", stop, { once: true })
  try {
    if (abort?.aborted) return ABORTED
    await manager.acquireSyncSubagentConcurrency(model, undefined, limit.signal)
  } catch (error) {
    if (abort?.aborted) return ABORTED
    if (!limit.signal.aborted) throw error
    return `Task not started: no slot for ${model} became free in ${formatDuration(startedAt)}, the time a foreground call waits (\`background_task.syncPollTimeoutMs\`). Nothing was launched, and the running work was left alone. The slots are held by:
${describeHolders(manager, model)}

Wait for one of them to finish, stop one with \`background_cancel(taskId="...")\`, or call again with run_in_background=true: a background task waits for its turn by itself.`
  } finally {
    clearTimeout(timer)
    abort?.removeEventListener("abort", stop)
  }
  if (!abort?.aborted) return undefined
  manager.releaseSyncSubagentConcurrency(model)
  return ABORTED
}
