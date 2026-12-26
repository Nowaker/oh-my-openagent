import type { BackgroundTaskConfig } from "../../config/schema"
import { isRecord, log } from "../../shared"
import { childNoticeHeader, readChildPause } from "./child-pause"
import { DEFAULT_MESSAGE_STALENESS_TIMEOUT_MS, DEFAULT_STALE_TIMEOUT_MS, TASK_TTL_MS } from "./constants"
import type { OpencodeClient } from "./opencode-client"
import { getSessionActivityFromClient } from "./session-activity"
import type { SessionStatusMap } from "./task-poller"
import type { BackgroundTask } from "./types"

/** Work in the opencode fork's `stage` that may stay silent for as long as it takes; `compaction.*` is too. */
const SILENT_WORK = new Set(["tool.run", "permission.wait", "question.wait", "pause.wait", "sqlite.wait"])
/** Enough to get past prompts queued behind the running turn. */
const NEWEST_MESSAGES = 10
/** Polls this far apart mean that the machine slept or its clock moved, not that the child was silent. */
const POLL_GAP_MS = 5 * 60_000
const READ_DEADLINE_MS = 5_000
/** A child whose check failed is read again after this long. */
const CHECK_INTERVAL_MS = 60_000
const TITLE = "BACKGROUND TASK SILENT"

type StageNode = { readonly name: string; readonly detail?: string; readonly since?: number }

/** What one poll saw of a busy or idle child. */
export type SilentChildObservation = {
  readonly task: BackgroundTask
  readonly sessionID: string
  readonly status: unknown
  /** Set for an idle child with a result, or whose turn may still go on, or of which that is not known. */
  readonly mayGoOn?: boolean
  /** Set for an idle child whose turn is over while todos or a goal are still open. */
  readonly openWork?: boolean
  /** Whether the task still is in the run, session and attempt the poll read, in this process. */
  readonly isCurrent: () => boolean
}

type Silence = {
  readonly isCurrent: () => boolean
  readonly stage: string
  lastUpdate: number | undefined
  since: number
  seenAt: number
  checkedAt?: number
  /** The notice the parent got, or will get, for this silence. */
  notice?: string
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
async function hasOpenTool(
  client: OpencodeClient,
  sessionID: string,
  directory: string,
  signal: AbortSignal,
): Promise<boolean | undefined> {
  const { data, error } = await client.session.messages({
    path: { id: sessionID },
    query: { directory, limit: NEWEST_MESSAGES },
    signal,
  })
  if (error || !data) return undefined
  const step = data.findLast(({ info }) => info.role === "assistant")
  return (
    step?.parts.some(
      (part) => part.type === "tool" && (part.state.status === "running" || part.state.status === "pending"),
    ) ?? false
  )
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

export function childSilentNotice(
  task: BackgroundTask,
  since: number,
  status: unknown,
  { lastError, openWork }: { readonly lastError?: string; readonly openWork?: string } = {},
): string {
  const minutes = Math.max(1, Math.round((Date.now() - since) / 60_000))
  const cancel = `\`background_cancel(taskId="${task.id}")\``
  const [doing, advice] = isIdle(status)
    ? [
        openWork === undefined
          ? "nothing; it is idle without a result, and no subagent, command or monitor of its own is running"
          : `nothing; it is idle although it has not finished, and nothing has set it going again\n- Still open: ${openWork}`,
        `The task still counts as running and takes a slot; nothing was stopped. You decide: leave it, or read what it has with \`background_output(task_id="${task.id}", full_session=true, from_end=true, message_limit=5)\` and end it with ${cancel}, which frees the slot.`,
      ]
    : [
        describeWork(status, lastError),
        `The task still runs; nothing was stopped. It may only be slow. You decide: leave it running, or stop it with ${cancel} and start the work again, on another model if this one does not answer.`,
      ]
  return `${childNoticeHeader(task, TITLE)}
- Silent since: ${new Date(since).toISOString()} (about ${minutes} min)
- Doing: ${doing}

${advice} You are told once per silence, and its result arrives as usual.
</system-reminder>`
}

/** What a status says about the child: the stage it is in, and whether that stage may be silent. */
function readWork(status: unknown): { idle: boolean; stage: string; atWork: boolean } {
  const idle = isIdle(status)
  const { path, also } = readStage(status)
  return {
    idle,
    stage: idle ? "idle" : path.map(({ name, since }) => `${name}@${since}`).join(" "),
    atWork: [...path, ...also].some(({ name }) => SILENT_WORK.has(name) || name.startsWith("compaction.")),
  }
}

/**
 * Watches running tasks for silence. From outside nobody can prove that a silent child hangs, so none is stopped: its
 * parent is told, once per silence. New output, a new stage or work that may be silent ends the silence. So does
 * whatever may still set an idle child going.
 */
export function createSilentChildWatch(deps: {
  client: OpencodeClient
  directory: string
  config: BackgroundTaskConfig | undefined
  tasks: () => Iterable<BackgroundTask>
  /** Whether a session has a running subagent, command or monitor of its own, or a notice still on its way to it. */
  hasOwnWork: (sessionID: string) => boolean
  /** The statuses of all sessions now, where an idle one may be missing; undefined when they cannot be read. */
  readStatuses: (signal: AbortSignal) => Promise<SessionStatusMap | undefined>
  /** What an idle child still has open, its todos and goal, in one line; undefined when nothing is. */
  readOpenWork: (sessionID: string, signal: AbortSignal) => Promise<string | undefined>
  /** Reads what a notice to the parent needs, and returns what queues it. */
  prepareNotice: (task: BackgroundTask, signal: AbortSignal) => Promise<(notice: string) => void>
}) {
  const silences = new WeakMap<BackgroundTask, Silence>()
  const checks = new Map<BackgroundTask, Promise<void>>()
  const openReads = new Set<AbortController>()
  let closed = false

  /** Runs one read, and ends its request at the deadline or on close. The wait ends then too, should the server ignore it. */
  const bounded = async <T>(read: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    if (closed) throw new Error("shutting down")
    const abort = new AbortController()
    const stopped = Promise.withResolvers<never>()
    abort.signal.addEventListener("abort", () => stopped.reject(abort.signal.reason), { once: true })
    const deadline = setTimeout(() => abort.abort(new Error(`no answer in ${READ_DEADLINE_MS} ms`)), READ_DEADLINE_MS)
    openReads.add(abort)
    try {
      return await Promise.race([read(abort.signal), stopped.promise])
    } finally {
      clearTimeout(deadline)
      openReads.delete(abort)
    }
  }

  // Open work may still be taken up by whatever keeps the child at it, so it gets twice the time.
  const limitOf = (idle: boolean, openWork: boolean, silence: Silence): number =>
    idle
      ? (deps.config?.taskTtlMs ?? TASK_TTL_MS) * (openWork ? 2 : 1)
      : silence.lastUpdate === undefined
        ? (deps.config?.messageStalenessTimeoutMs ?? DEFAULT_MESSAGE_STALENESS_TIMEOUT_MS)
        : (deps.config?.staleTimeoutMs ?? DEFAULT_STALE_TIMEOUT_MS)

  /** Whether nothing the manager has seen since ended this silence. */
  const goesOn = (task: BackgroundTask, silence: Silence): boolean =>
    silences.get(task) === silence &&
    !closed &&
    silence.isCurrent() &&
    task.pausedAt === undefined &&
    task.progress?.lastUpdate.getTime() === silence.lastUpdate

  /** Takes one status into the child's silence, and returns the silence once it is over the limit and untold. */
  const track = ({
    task,
    sessionID,
    status,
    mayGoOn,
    openWork = false,
    isCurrent,
  }: SilentChildObservation): Silence | undefined => {
    const now = Date.now()
    const lastUpdate = task.progress?.lastUpdate.getTime()
    const { idle, atWork, ...work } = readWork(status)
    const stage = idle && openWork ? "idle with open work" : work.stage

    let silence = silences.get(task)
    const slept = silence !== undefined && Math.abs(now - silence.seenAt) > POLL_GAP_MS
    if (
      !silence ||
      !silence.isCurrent() ||
      silence.lastUpdate !== lastUpdate ||
      (silence.stage !== stage && (idle || silence.lastError === undefined))
    ) {
      const newStageOnly = silence?.isCurrent() === true && silence.lastUpdate === lastUpdate
      const since = slept || newStageOnly ? now : (lastUpdate ?? task.startedAt?.getTime() ?? now)
      silence = { isCurrent, stage, lastUpdate, since, seenAt: now }
      silences.set(task, silence)
    } else if (slept) {
      silence.since = now
    }
    silence.seenAt = now
    silence.lastError = readRetryError(status) ?? silence.lastError

    if (atWork || (idle && (mayGoOn || deps.hasOwnWork(sessionID)))) {
      silences.set(task, { isCurrent, stage, lastUpdate, since: now, seenAt: now })
      return undefined
    }
    const limit = limitOf(idle, openWork, silence)
    return limit === 0 || silence.notice !== undefined || now - silence.since <= limit ? undefined : silence
  }

  /** Makes sure that the silence is real, and tells the parent. */
  const check = async (seen: SilentChildObservation, silence: Silence): Promise<void> => {
    const { task, sessionID } = seen
    const idle = isIdle(seen.status)
    if (!idle) {
      // The stage misses tools the engine runs outside its usual wrapper, and an opencode without stages shows none.
      const openTool = await bounded((signal) => hasOpenTool(deps.client, sessionID, deps.directory, signal))
      if (openTool === undefined || !goesOn(task, silence)) return
      if (openTool) {
        const now = Date.now()
        silences.set(task, { ...silence, since: now, seenAt: now, lastError: undefined })
        return
      }
    }
    const stored = await bounded((signal) =>
      getSessionActivityFromClient(deps.client, sessionID, deps.directory, signal),
    )
    if (stored.type === "unavailable" || !goesOn(task, silence)) return
    if (
      stored.type === "activity" &&
      stored.activity.getTime() > (silence.lastUpdate ?? task.startedAt?.getTime() ?? 0)
    ) {
      // The engine stored work whose events never arrived here.
      task.progress = { ...(task.progress ?? { toolCalls: 0 }), lastUpdate: stored.activity }
      silence.lastUpdate = stored.activity.getTime()
      silence.since = Math.max(silence.since, silence.lastUpdate)
    }
    const openWork = seen.openWork ? await bounded((signal) => deps.readOpenWork(sessionID, signal)) : undefined
    if (seen.openWork && openWork === undefined) return
    const queue = await bounded((signal) => deps.prepareNotice(task, signal))

    // The status is older than the reads by now.
    const statuses = await bounded(deps.readStatuses)
    if (!statuses || !goesOn(task, silence)) return
    const status = statuses[sessionID] ?? { type: "idle" }
    if (readChildPause(status) || readWork(status).idle !== idle || track({ ...seen, status }) !== silence) return
    silence.notice = childSilentNotice(task, silence.since, status, { lastError: silence.lastError, openWork })
    log("[background-agent] A child has been silent for its whole limit; telling its parent:", {
      taskId: task.id,
      sessionID,
      stage: silence.stage,
    })
    queue(silence.notice)
  }

  return {
    /**
     * Takes what one poll saw. What has to be read before the parent is told runs beside the poll, one check per child
     * at a time, so a read that hangs holds up nothing else.
     */
    observe(seen: SilentChildObservation): void {
      const { task, sessionID } = seen
      if (closed || !seen.isCurrent()) return
      const silence = track(seen)
      const now = Date.now()
      if (!silence || checks.has(task) || now - (silence.checkedAt ?? 0) < CHECK_INTERVAL_MS) return
      silence.checkedAt = now
      checks.set(
        task,
        check(seen, silence)
          .catch((error: unknown) => {
            log("[background-agent] Could not check a silent child:", {
              taskId: task.id,
              sessionID,
              error: String(error),
            })
          })
          .finally(() => checks.delete(task)),
      )
    },

    /** Whether a queued notice speaks of a silence that has ended since. */
    isOutdated(notice: string): boolean {
      if (!notice.startsWith(`<system-reminder>\n[${TITLE}]`)) return false
      for (const task of deps.tasks()) {
        const silence = silences.get(task)
        if (silence?.notice === notice) return !goesOn(task, silence)
      }
      return true
    },

    /** Ends the open checks and their requests; nothing is told any more. */
    close(): void {
      closed = true
      for (const read of openReads) read.abort(new Error("shutting down"))
    },

    /** The checks still running. */
    checks: checks as ReadonlyMap<BackgroundTask, Promise<void>>,
  }
}
