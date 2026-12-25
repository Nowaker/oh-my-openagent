import type { BackgroundTaskConfig } from "../../config/schema"
import { isRecord, log } from "../../shared"
import { childNoticeHeader } from "./child-pause"
import { DEFAULT_MESSAGE_STALENESS_TIMEOUT_MS, DEFAULT_STALE_TIMEOUT_MS, TASK_TTL_MS } from "./constants"
import type { OpencodeClient } from "./opencode-client"
import { getSessionActivityFromClient } from "./session-activity"
import type { BackgroundTask } from "./types"

/** Work in the opencode fork's `stage` that may stay silent for as long as it takes; `compaction.*` is too. */
const SILENT_WORK = new Set(["tool.run", "permission.wait", "question.wait", "pause.wait", "sqlite.wait"])
/** Enough to get past prompts queued behind the running turn. */
const NEWEST_MESSAGES = 10
/** Polls this far apart mean that the machine slept or its clock moved, not that the child was silent. */
const POLL_GAP_MS = 5 * 60_000

type StageNode = { readonly name: string; readonly detail?: string; readonly since?: number }

type Silence = {
  readonly runId: string | undefined
  readonly stage: string
  lastUpdate: number | undefined
  since: number
  seenAt: number
  told: boolean
  /** The error of the last failed model request. The stages around its retries are no new work: only output ends the silence. */
  lastError?: string
}

function stageNodes(value: unknown): StageNode[] {
  return Array.isArray(value)
    ? value.flatMap((node) =>
        isRecord(node) && typeof node.name === "string"
          ? [
              {
                name: node.name,
                ...(typeof node.detail === "string" && { detail: node.detail }),
                ...(typeof node.since === "number" && { since: node.since }),
              },
            ]
          : [],
      )
    : []
}

function readStage(status: unknown): { path: StageNode[]; also: StageNode[] } {
  const stage = isRecord(status) && isRecord(status.stage) ? status.stage : {}
  return { path: stageNodes(stage.path), also: stageNodes(stage.also) }
}

/** Whether the child's newest step has an unfinished tool call; undefined when its messages cannot be read. */
async function hasOpenTool(client: OpencodeClient, sessionID: string, directory: string): Promise<boolean | undefined> {
  try {
    const { data, error } = await client.session.messages({
      path: { id: sessionID },
      query: { directory, limit: NEWEST_MESSAGES },
    })
    if (error || !data) return undefined
    const step = data.findLast(({ info }) => info.role === "assistant")
    return (
      step?.parts.some(
        (part) => part.type === "tool" && (part.state.status === "running" || part.state.status === "pending"),
      ) ?? false
    )
  } catch (error) {
    log("[background-agent] Could not read a silent child's messages:", { sessionID, error: String(error) })
    return undefined
  }
}

function readRetryError(status: unknown): string | undefined {
  if (!isRecord(status) || status.type !== "retry") return undefined
  return (typeof status.message === "string" && status.message.replace(/\s+/g, " ").trim()) || "not reported"
}

function describeWork(status: unknown, lastError: string | undefined): string {
  const work = readStage(status).path.at(-1)
  const doing = work
    ? `\`${work.name}\`${work.detail ? ` (${work.detail})` : ""}${work.since ? ` since ${new Date(work.since).toISOString()}` : ""}`
    : "not known"
  return lastError === undefined ? doing : `retrying a failed model request, now ${doing}\n- Last error: ${lastError}`
}

function isIdle(status: unknown): boolean {
  return isRecord(status) && status.type === "idle"
}

export function childSilentNotice(task: BackgroundTask, since: number, status: unknown, lastError?: string): string {
  const minutes = Math.max(1, Math.round((Date.now() - since) / 60_000))
  const cancel = `\`background_cancel(taskId="${task.id}")\``
  const [doing, advice] = isIdle(status)
    ? [
        "nothing; it is idle without having finished, and no subagent, command or monitor of its own is running",
        `The task still counts as running and takes a slot; nothing was stopped. You decide: leave it, or read what it has with \`background_output(task_id="${task.id}", full_session=true, from_end=true, message_limit=5)\` and end it with ${cancel}, which frees the slot.`,
      ]
    : [
        describeWork(status, lastError),
        `The task still runs; nothing was stopped. It may only be slow. You decide: leave it running, or stop it with ${cancel} and start the work again, on another model if this one does not answer.`,
      ]
  return `${childNoticeHeader(task, "BACKGROUND TASK SILENT")}
- Silent since: ${new Date(since).toISOString()} (about ${minutes} min)
- Doing: ${doing}

${advice} You are told once per silence, and its result arrives as usual.
</system-reminder>`
}

/**
 * Watches running tasks for silence. From outside nobody can prove that a silent child hangs, so none is stopped: its
 * parent is told, once per silence. New output, a new stage or work that may be silent ends the silence. So does work an
 * idle child still waits for.
 */
export function createSilentChildWatch(deps: {
  client: OpencodeClient
  directory: string
  config: BackgroundTaskConfig | undefined
  /** Whether a session has a running subagent, command or monitor of its own, or a notice still on its way to it. */
  hasOwnWork: (sessionID: string) => boolean
  tell: (task: BackgroundTask, notice: string) => Promise<void>
}) {
  const silences = new WeakMap<BackgroundTask, Silence>()

  /** Takes the status of a busy or idle child as one poll read it. */
  return async (task: BackgroundTask, sessionID: string, status: unknown): Promise<void> => {
    const now = Date.now()
    const { runId } = task
    const lastUpdate = task.progress?.lastUpdate.getTime()
    const { path, also } = readStage(status)
    const idle = isIdle(status)
    const stage = idle ? "idle" : path.map(({ name, since }) => `${name}@${since}`).join(" ")

    let silence = silences.get(task)
    const slept = silence !== undefined && Math.abs(now - silence.seenAt) > POLL_GAP_MS
    if (
      !silence ||
      silence.runId !== runId ||
      silence.lastUpdate !== lastUpdate ||
      (silence.stage !== stage && (idle || silence.lastError === undefined))
    ) {
      const newStageOnly = silence !== undefined && silence.lastUpdate === lastUpdate
      const since = slept || newStageOnly ? now : (lastUpdate ?? task.startedAt?.getTime() ?? now)
      silence = { runId, stage, lastUpdate, since, seenAt: now, told: false }
      silences.set(task, silence)
    } else if (slept) {
      silence.since = now
    }
    silence.seenAt = now
    silence.lastError = readRetryError(status) ?? silence.lastError

    const atWork = () => {
      silence.since = now
      silence.told = false
      silence.lastError = undefined
    }
    if ([...path, ...also].some(({ name }) => SILENT_WORK.has(name) || name.startsWith("compaction."))) return atWork()
    if (idle && deps.hasOwnWork(sessionID)) return atWork()

    const limit = idle
      ? (deps.config?.taskTtlMs ?? TASK_TTL_MS)
      : lastUpdate === undefined
        ? (deps.config?.messageStalenessTimeoutMs ?? DEFAULT_MESSAGE_STALENESS_TIMEOUT_MS)
        : (deps.config?.staleTimeoutMs ?? DEFAULT_STALE_TIMEOUT_MS)
    if (limit === 0 || silence.told || now - silence.since <= limit) return

    // The stage misses tools the engine runs outside its usual wrapper, and an opencode without stages shows none.
    const openTool = idle ? false : await hasOpenTool(deps.client, sessionID, deps.directory)
    if (openTool === undefined) return
    if (openTool) return atWork()
    const stored = await getSessionActivityFromClient(deps.client, sessionID, deps.directory)
    if (stored.type === "unavailable") return
    // Output or another run came in during the reads.
    if (task.status !== "running" || task.sessionId !== sessionID || task.runId !== runId) return
    if (task.progress?.lastUpdate.getTime() !== lastUpdate) return
    if (stored.type === "activity" && stored.activity.getTime() > (lastUpdate ?? task.startedAt?.getTime() ?? 0)) {
      // The engine stored work whose events never arrived here.
      task.progress = { ...(task.progress ?? { toolCalls: 0 }), lastUpdate: stored.activity }
      silence.lastUpdate = stored.activity.getTime()
      silence.since = Math.max(silence.since, silence.lastUpdate)
      if (now - silence.since <= limit) return
    }

    silence.told = true
    log("[background-agent] A child has been silent for its whole limit; telling its parent:", {
      taskId: task.id,
      sessionID,
      stage,
    })
    try {
      await deps.tell(task, childSilentNotice(task, silence.since, status, silence.lastError))
    } catch (error) {
      silence.told = false
      log("[background-agent] Could not tell a silent child's parent:", { taskId: task.id, error: String(error) })
    }
  }
}
