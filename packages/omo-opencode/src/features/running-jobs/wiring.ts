import { readFileSync } from "node:fs"
import { join } from "node:path"
import { getDataDir } from "../../shared/data-path"
import { log } from "../../shared/logger"
import { recoveryPointerRunID, terminalRunIDs } from "../background-agent/parent-wake-run-notice"
import { formatLostJobNotice } from "./lost-notice"
import { openedSession, RunningJobsLedger, undeliveredOutputId, type RunningJobsRecord } from "./ledger"
import type { ParentWakeReceipt, RunningJob } from "./types"

/** The version of opencode's and its shell's files about a command that can outlive its opencode. */
const SHELL_JOBS_PROTOCOL = 2

/** Tells the other plugins of this process that a command that outlives its opencode is not reported lost here. */
const SHELL_JOBS_KNOWN = Symbol.for("oh-my-openagent.shell-jobs.v2")

/** How long after start a process claims the session it opened: its server must answer before a notice can wake it. */
export const STARTUP_CLAIM_DELAY_MS = 5_000

type TaskSource = {
  listUnfinishedTasks(): ReadonlyArray<{
    id: string
    readonly runId?: string
    parentSessionId: string
    description: string
    agent: string
    sessionId?: string
    startedAt?: Date
    queuedAt?: Date
    prompt: string
    status: string
  }>
  /** Wakes owed to a parent session; a finished task's result reaches its parent only through one. */
  listUndeliveredParentWakes?(): ReadonlyArray<{
    sessionID: string
    notifications: readonly string[]
    queuedAt?: number
    holdReason?: string
    holds?: ReadonlyArray<{ readonly reason: string }>
    receipts?: readonly ParentWakeReceipt[]
  }>
  restoreParentWakeReceipt?(sessionID: string, receipt: ParentWakeReceipt): void
  queueSessionNotice(sessionID: string, notification: string): Promise<void>
  recoverInterruptedTaskRuns?(parentSessionId: string): Promise<void>
}
type MonitorSource = {
  listRunning(): ReadonlyArray<{
    id: string
    parentSessionId: string
    label: string
    command: string
    startedAt: Date
    timeoutMs?: number
    outputFile?: string
  }>
  /** Finished monitors with output their session has not been given yet. */
  listUndelivered?(): ReadonlyArray<{
    id: string
    parentSessionId: string
    label: string
    queuedAt: number
    notices: readonly string[]
    outputFile?: string
  }>
}
type BashSource = {
  listAll(): ReadonlyArray<{
    id: string
    sessionID: string
    command: string
    tool?: string
    outputPath: string
    startedAt: number
    timeoutMs: number | null
    survivesRestart?: true
  }>
  heardOf?(id: string): boolean
}

export function createRunningJobsLedger(input: {
  readonly backgroundManager: TaskSource
  readonly monitorManager?: MonitorSource
  readonly bashBackgroundManager: BashSource
  readonly argv?: readonly string[]
  readonly root?: string
  readonly shellJobsRoot?: string
  readonly pid?: number
  readonly isAlive?: (pid: number) => boolean
  readonly reserveOwnerWork?: () => Disposable
}): RunningJobsLedger {
  const tasks = (): RunningJobsRecord["jobs"] =>
    input.backgroundManager.listUnfinishedTasks().map((task) => ({
      kind: "task",
      id: task.id,
      sessionId: task.parentSessionId,
      description: task.description,
      startedAt: (task.startedAt ?? task.queuedAt ?? new Date()).toISOString(),
      agent: task.agent,
      ...(task.runId !== undefined ? { runId: task.runId } : {}),
      ...(task.sessionId ? { childSessionId: task.sessionId } : { prompt: task.prompt }),
    }))
  const wakes = (): RunningJob[] =>
    (input.backgroundManager.listUndeliveredParentWakes?.() ?? []).map((wake) => {
      const reasons = [...new Set([...(wake.holds ?? []).map(({ reason }) => reason), ...(wake.holdReason ? [wake.holdReason] : [])])]
      return {
        kind: "wake",
        id: `wake_${wake.sessionID}`,
        sessionId: wake.sessionID,
        description: `${wake.notifications.length} undelivered background notice${wake.notifications.length === 1 ? "" : "s"}${reasons.length ? ` (${reasons.join(", ")})` : ""}`,
        startedAt: new Date(wake.queuedAt ?? Date.now()).toISOString(),
        notifications: [...wake.notifications],
        ...(wake.receipts?.length ? { receipts: wake.receipts } : {}),
      }
    })
  const monitors = (): RunningJob[] =>
    (input.monitorManager?.listRunning() ?? []).map((record) => ({
      kind: "monitor",
      id: record.id,
      sessionId: record.parentSessionId,
      description: record.label,
      startedAt: record.startedAt.toISOString(),
      command: record.command,
      ...(record.timeoutMs !== undefined ? { timeoutMs: record.timeoutMs } : {}),
      ...(record.outputFile ? { outputPath: record.outputFile } : {}),
    }))
  const monitorOutput = (): RunningJob[] =>
    (input.monitorManager?.listUndelivered?.() ?? []).map((output) => ({
      kind: "wake",
      id: undeliveredOutputId(output.id),
      sessionId: output.parentSessionId,
      description: `${output.notices.length} undelivered notice${output.notices.length === 1 ? "" : "s"} of monitor ${JSON.stringify(output.label)}`,
      startedAt: new Date(output.queuedAt).toISOString(),
      notifications: output.notices,
      ...(output.outputFile ? { outputPath: output.outputFile } : {}),
    }))
  const commands = (): RunningJob[] =>
    input.bashBackgroundManager.listAll().map((record) => ({
      kind: "bash",
      id: record.id,
      sessionId: record.sessionID,
      description: record.command.slice(0, 80),
      startedAt: new Date(record.startedAt).toISOString(),
      command: record.command,
      ...(record.tool !== undefined ? { tool: record.tool } : {}),
      outputPath: record.outputPath,
      ...(record.timeoutMs !== null ? { timeoutMs: record.timeoutMs } : {}),
      ...(record.survivesRestart ? { survivesRestart: true } : {}),
    }))

  const recoverInterruptedTaskRuns = input.backgroundManager.recoverInterruptedTaskRuns?.bind(input.backgroundManager)
  const ledger = new RunningJobsLedger({
    sources: [tasks, wakes, monitors, monitorOutput, commands],
    ...(input.root ? { root: input.root } : {}),
    ...(input.pid !== undefined ? { pid: input.pid } : {}),
    ...(input.isAlive ? { isAlive: input.isAlive } : {}),
    ...(input.reserveOwnerWork ? { reserveOwnerWork: input.reserveOwnerWork } : {}),
    ...(recoverInterruptedTaskRuns ? { recoverInterruptedTaskRuns } : {}),
    runsOn: (id) => input.bashBackgroundManager.heardOf?.(id) || canBeFollowed(input.shellJobsRoot ?? shellJobsRoot(), id),
    onLost: (sessionID, jobs) => {
      log("[running-jobs] Reporting jobs an earlier process left unfinished:", {
        sessionID,
        jobs: jobs.map((job) => job.id),
      })
      const handoffs: Promise<void>[] = []
      for (const job of jobs) {
        for (const receipt of job.receipts ?? []) input.backgroundManager.restoreParentWakeReceipt?.(sessionID, receipt)
        if (job.tool !== undefined) continue
        const keyed = new Set(job.receipts?.map(({ notice }) => notice))
        const notifications = job.notifications?.filter(
          (notice) => !keyed.has(notice) && terminalRunIDs(notice).length === 0 && recoveryPointerRunID(notice) === undefined,
        )
        if (job.kind === "wake" && job.notifications && notifications?.length === 0) continue
        const replay = notifications ? { ...job, notifications } : job
        const handoff = input.backgroundManager.queueSessionNotice(sessionID, formatLostJobNotice(replay)).catch((error: unknown) => {
          log("[running-jobs] Could not deliver a lost-job notice:", { sessionID, id: job.id, error: String(error) })
        })
        if (input.reserveOwnerWork) handoffs.push(handoff)
      }
      if (handoffs.length > 0) return Promise.all(handoffs).then(() => undefined)
    },
  })

  Reflect.set(globalThis, SHELL_JOBS_KNOWN, true)
  const opened = input.argv ? openedSession(input.argv, () => undefined) : openedSession()
  if (opened) ledger.scheduleStartupClaim(opened, STARTUP_CLAIM_DELAY_MS)
  return ledger
}

/** Where the opencode fork keeps, per bash command, what a later opencode needs to follow it. */
const shellJobsRoot = () => join(getDataDir(), "opencode", "shell-jobs")

/** By the same file opencode itself goes by when it takes a command over, whether or not the command had started. */
function canBeFollowed(root: string, id: string): boolean | "unknown" {
  try {
    const handle: unknown = JSON.parse(readFileSync(join(root, id, "handle.json"), "utf8"))
    return typeof handle === "object" && handle !== null && "version" in handle && handle.version === SHELL_JOBS_PROTOCOL
  } catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && "code" in error && error.code === "ENOENT")) return false
    log("[running-jobs] Could not read whether a command still runs:", { id, error: String(error) })
    return "unknown"
  }
}
