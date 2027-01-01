import { hostname as osHostname } from "node:os"
import { execFileSync } from "node:child_process"
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"
import { getDataDir } from "../../shared/data-path"
import { log } from "../../shared/logger"
import { tasksIn } from "../background-agent/parent-wake-run-notice"
import type { RunningJob } from "./types"

export const RUNNING_JOBS_FLUSH_INTERVAL_MS = 1_000
const OLD_RECEIPTS_START_DELAY_MS = 30_000
/** A session parked for less than this may still open and check its receipts. A notice older than that helps nobody. */
export const OLD_RECEIPT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000

const RunningJobSchema = z.object({
  kind: z.enum(["task", "monitor", "bash", "wake"]),
  id: z.string().min(1),
  runId: z.string().optional(),
  sessionId: z.string().min(1),
  description: z.string(),
  startedAt: z.string(),
  childSessionId: z.string().optional(),
  agent: z.string().optional(),
  prompt: z.string().optional(),
  command: z.string().optional(),
  tool: z.string().optional(),
  timeoutMs: z.number().optional(),
  outputPath: z.string().optional(),
  survivesRestart: z.literal(true).optional(),
  notifications: z.array(z.string()).readonly().optional(),
  receipts: z.array(z.object({
    notice: z.string(), part: z.object({ key: z.string().min(1), text: z.string() }),
    shouldReply: z.boolean(), dispatchedAt: z.number(), admitOnly: z.literal(true).optional(),
  })).readonly().optional(),
})

export const RunningJobsRecordSchema = z.object({
  version: z.literal(1),
  sessionId: z.string().min(1),
  owner: z.object({ pid: z.number().int(), hostname: z.string() }),
  updatedAt: z.string(),
  jobs: z.array(RunningJobSchema),
})
export type RunningJobsRecord = z.infer<typeof RunningJobsRecordSchema>

const SAFE_SESSION_ID = /^[A-Za-z0-9_-]+$/
const CLAIMED_FILE = /^([A-Za-z0-9_-]+\.json)\.claimed-(\d+)$/

export function runningJobsRoot(): string {
  return join(getDataDir(), "omo", "running-jobs")
}

/** The id of the entry for a finished monitor's undelivered output, which replaces the monitor's own entry. */
export function undeliveredOutputId(monitorId: string): string {
  return `wake_${monitorId}`
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM"
  }
}

/**
 * Whether any plugin instance or process that still runs has recorded unfinished jobs of this session. True as well for
 * a record that cannot be judged: an unreadable one, or one written on another host.
 */
export function mayHaveRecordedJobs(sessionID: string, root = runningJobsRoot()): boolean {
  if (!SAFE_SESSION_ID.test(sessionID)) return true
  try {
    const { owner, jobs } = RunningJobsRecordSchema.parse(JSON.parse(readFileSync(join(root, `${sessionID}.json`), "utf8")))
    return jobs.length > 0 && (owner.hostname !== osHostname() || pidAlive(owner.pid))
  } catch (error) {
    return !isMissing(error)
  }
}

export interface RunningJobsLedgerDeps {
  /** Each source lists the unfinished jobs of one kind, across every session this process serves. */
  readonly sources: ReadonlyArray<() => RunningJob[]>
  /** Jobs a previous process of the session left unfinished. */
  readonly onLost: (sessionID: string, jobs: RunningJob[]) => void | Promise<void>
  /**
   * Whether a bash command an earlier process listed goes on without it, so its session hears how it really ends;
   * "unknown" when that cannot be read.
   */
  readonly runsOn?: (id: string) => boolean | "unknown"
  /** Resolves after deciding and scheduling recovery, without waiting for a parent prompt. */
  readonly recoverInterruptedTaskRuns?: (parentSessionId: string) => Promise<void>
  readonly reserveOwnerWork?: () => Disposable
  readonly root?: string
  readonly pid?: number
  readonly hostname?: string
  readonly isAlive?: (pid: number) => boolean
  readonly now?: () => number
}

/**
 * Background tasks, monitors and background bash commands run inside the opencode process of the session that started
 * them, so they end with it, except a command marked `survivesRestart`. This ledger writes one file per session that has unfinished jobs, which is what lets
 * Vibeterm hold a restart of that session's tab, and what the next process of the session reads to tell it which jobs
 * were lost and how to resume them. The file stops changing once the process shuts down, after a last look for what
 * came up since the last write, so jobs the shutdown itself ends stay recorded; a killed process leaves its last state.
 */
export class RunningJobsLedger {
  private readonly written = new Map<string, string>()
  private readonly claimed = new Set<string>()
  private readonly recoveries = new Map<string, Promise<void>>()
  private frozen = false
  private timer: ReturnType<typeof setInterval> | undefined
  private oldReceiptsTimer: ReturnType<typeof setTimeout> | undefined
  private startupClaim: { readonly timer: ReturnType<typeof setTimeout>; readonly hold: Disposable } | undefined

  constructor(private readonly deps: RunningJobsLedgerDeps) {}

  scheduleStartupClaim(sessionID: string, delayMs: number): void {
    if (!this.deps.reserveOwnerWork) {
      setTimeout(() => { void this.claimSession(sessionID) }, delayMs).unref?.()
      return
    }
    if (this.frozen || this.startupClaim || !SAFE_SESSION_ID.test(sessionID)) return
    const hold = this.reserveClaim()
    if (!hold) return
    const timer = setTimeout(() => {
      this.startupClaim = undefined
      void this.claim(sessionID, true, hold)
    }, delayMs)
    this.startupClaim = { timer, hold }
    timer.unref?.()
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => this.flush(), RUNNING_JOBS_FLUSH_INTERVAL_MS)
    this.timer.unref?.()
    this.returnClaimedFiles()
    this.oldReceiptsTimer = setTimeout(() => this.dropOldReceipts(), OLD_RECEIPTS_START_DELAY_MS)
    this.oldReceiptsTimer.unref?.()
  }

  shutdown(): void {
    if (!this.frozen) this.recordWhatIsNew()
    this.frozen = true
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    clearTimeout(this.oldReceiptsTimer)
    const startupClaim = this.startupClaim
    this.startupClaim = undefined
    if (startupClaim) {
      clearTimeout(startupClaim.timer)
      startupClaim.hold[Symbol.dispose]()
    }
  }

  /** Only adds to the files: a manager that shut down first may have dropped its jobs already. */
  private recordWhatIsNew(): void {
    for (const [sessionID, jobs] of this.unfinishedJobs()) {
      // Claiming an earlier process's file now would report its jobs to a manager that is shutting down.
      if (!this.claimed.has(sessionID) && existsSync(this.path(sessionID))) continue
      const ids = new Set(jobs.map(({ id }) => id))
      const recorded: RunningJob[] = JSON.parse(this.written.get(sessionID) ?? "[]")
      this.record(sessionID, [...jobs, ...recorded.filter(({ id }) => !ids.has(id) && !ids.has(undeliveredOutputId(id)))])
    }
  }

  private unfinishedJobs(): Map<string, RunningJob[]> {
    const bySession = new Map<string, RunningJob[]>()
    for (const source of this.deps.sources) {
      let jobs: RunningJob[]
      try {
        jobs = source()
      } catch (error) {
        log("[running-jobs] A job source failed:", { error: String(error) })
        continue
      }
      for (const job of jobs) {
        if (!SAFE_SESSION_ID.test(job.sessionId)) continue
        bySession.set(job.sessionId, [...(bySession.get(job.sessionId) ?? []), job])
      }
    }
    return bySession
  }

  private record(sessionID: string, jobs: RunningJob[]): void {
    const body = JSON.stringify(jobs)
    if (this.written.get(sessionID) === body) return
    this.write(sessionID, jobs)
    this.written.set(sessionID, body)
  }

  flush(): void {
    if (this.frozen) return
    const bySession = this.unfinishedJobs()
    for (const [sessionID, jobs] of bySession) {
      // Refusal must also prevent replacing the earlier process's unclaimed record.
      if (!this.claimed.has(sessionID) && this.claim(sessionID, false) === false) continue
      this.record(sessionID, jobs)
    }
    for (const sessionID of [...this.written.keys()]) {
      if (bySession.has(sessionID)) continue
      this.remove(this.path(sessionID))
      this.written.delete(sessionID)
    }
  }

  claimSession(sessionID: string, options?: { readonly recoverDurableRuns: boolean }): void | Promise<void> {
    if (!SAFE_SESSION_ID.test(sessionID)) return
    if (this.deps.reserveOwnerWork && this.frozen) return
    const recover = options?.recoverDurableRuns !== false
    if (this.claimed.has(sessionID)) {
      if (!recover || this.frozen || !this.deps.recoverInterruptedTaskRuns) return
      const recovery = this.recoveries.get(sessionID)
      if (recovery) return recovery
    }
    const result = this.claim(sessionID, recover)
    if (result !== false) return result
  }

  private reserveClaim(): Disposable | false | undefined {
    try {
      return this.deps.reserveOwnerWork?.()
    } catch (error) {
      if (!(error instanceof Error)) throw error
      return false
    }
  }

  private claim(sessionID: string, recover: boolean, hold = this.reserveClaim()): false | void | Promise<void> {
    if (hold === false) return false
    let notices: void | Promise<void> = undefined
    let recovery: void | Promise<void> = undefined
    try {
      notices = this.claimLostJobs(sessionID)
      if (recover && !this.frozen) recovery = this.recoverInterruptedRuns(sessionID)
      return recovery
    } finally {
      // A notice can reenter the chat hook, which awaits recovery but must not wait on its own handoff.
      if (hold && (notices || recovery)) {
        void Promise.allSettled([notices, recovery]).then(() => hold[Symbol.dispose]()).catch((error: unknown) => {
          log("[running-jobs] Could not release a claim reservation:", { sessionID, error: String(error) })
        })
      } else hold?.[Symbol.dispose]()
    }
  }

  private recoverInterruptedRuns(sessionID: string): void | Promise<void> {
    const { recoverInterruptedTaskRuns } = this.deps
    if (!recoverInterruptedTaskRuns) return

    const inFlight = this.recoveries.get(sessionID)
    if (inFlight) return inFlight
    const recovery = Promise.resolve()
      .then(() => recoverInterruptedTaskRuns(sessionID))
      .catch((error: unknown) => {
        log("[running-jobs] Could not recover interrupted task runs:", {
          sessionID,
          error: error instanceof Error ? error.message : String(error),
        })
      })
      .finally(() => {
        this.recoveries.delete(sessionID)
      })
    this.recoveries.set(sessionID, recovery)
    return recovery
  }

  private claimLostJobs(sessionID: string): void | Promise<void> {
    if (this.claimed.has(sessionID)) return
    this.claimed.add(sessionID)
    let lost: RunningJob[]
    try {
      lost = this.takeLost(sessionID)
    } catch (error) {
      log("[running-jobs] Could not read a session's unfinished jobs:", { sessionID, error: String(error) })
      return
    }
    if (lost.length > 0) return this.deps.onLost(sessionID, lost)
  }

  path(sessionID: string): string {
    return join(this.deps.root ?? runningJobsRoot(), `${sessionID}.json`)
  }

  /**
   * Removes the files that processes of this host left when all they still hold is receipts older than the limit. A
   * receipt only says that sending was tried, so a notice that never arrived is given up as well; the log names its
   * tasks. A file that also names a lost job, or a notice that was not sent yet, stays until its session opens.
   */
  dropOldReceipts(): void {
    const root = this.deps.root ?? runningJobsRoot()
    const sentBefore = (this.deps.now ?? Date.now)() - OLD_RECEIPT_MAX_AGE_MS
    const isOldReceipt = ({ kind, notifications = [], receipts = [] }: RunningJob) => kind === "wake" && receipts.length > 0 &&
      receipts.every(({ dispatchedAt }) => dispatchedAt < sentBefore) &&
      notifications.every((notice) => receipts.some((receipt) => receipt.notice === notice))
    const host = this.deps.hostname ?? osHostname()
    const dropped: Record<string, { receipts: number; tasks: string[] }> = {}
    try {
      for (const name of readdirSync(root)) {
        const sessionID = name.endsWith(".json") ? name.slice(0, -".json".length) : ""
        if (!SAFE_SESSION_ID.test(sessionID)) continue
        try {
          const receipts = this.takeLeft(sessionID, ({ owner, jobs }) => owner.hostname === host && jobs.length > 0 && jobs.every(isOldReceipt) ? jobs : undefined)
            .flatMap((job) => job.receipts ?? [])
          if (receipts.length === 0) continue
          dropped[sessionID] = { receipts: receipts.length, tasks: [...new Set(receipts.flatMap(({ notice }) => tasksIn(notice).map(({ id }) => id)))] }
        } catch (error) {
          log("[running-jobs] Could not check a session's old receipts:", { sessionID, error: String(error) })
        }
      }
    } catch (error) {
      if (!isMissing(error)) log("[running-jobs] Could not list the jobs files:", { error: String(error) })
    }
    if (Object.keys(dropped).length > 0) log("[running-jobs] Gave up receipts older than 14 days, whether or not their notices arrived:", { dropped })
  }

  /** Puts back what a process claimed and did not get to report or remove before it ended, unless the session has a newer file. */
  private returnClaimedFiles(): void {
    const root = this.deps.root ?? runningJobsRoot()
    try {
      for (const name of readdirSync(root)) {
        const [, fileName, pid] = CLAIMED_FILE.exec(name) ?? []
        if (!fileName || (this.deps.isAlive ?? pidAlive)(Number(pid))) continue
        this.putBack(join(root, name), join(root, fileName))
      }
    } catch (error) {
      if (!isMissing(error)) log("[running-jobs] Could not return claimed jobs files:", { error: String(error) })
    }
  }

  private takeLost(sessionID: string): RunningJob[] {
    return this.takeLeft(sessionID, ({ jobs }) => jobs.flatMap((job): RunningJob[] => {
      if (job.kind === "task") return job.runId === undefined ? [job] : []
      if (job.kind !== "bash") return [job]
      // Its mark can be missing: a process killed right after the start had no time to write it.
      const runsOn = job.survivesRestart || this.deps.runsOn?.(job.id)
      if (runsOn === "unknown") return [{ ...job, unchecked: true }]
      return runsOn ? [] : [job]
    }))
  }

  /** Takes over what `pick` wants of the record a process that is gone left of a session, and removes its file. Without a pick the file stays. */
  private takeLeft(sessionID: string, pick: (record: RunningJobsRecord) => RunningJob[] | undefined): RunningJob[] {
    const file = this.path(sessionID)
    let raw: string
    try {
      raw = readFileSync(file, "utf8")
    } catch (error) {
      if (isMissing(error)) return []
      throw error
    }
    const parsed = RunningJobsRecordSchema.safeParse(JSON.parse(raw))
    if (!parsed.success || parsed.data.sessionId !== sessionID) return []
    const { owner } = parsed.data
    const pid = this.deps.pid ?? process.pid
    const host = this.deps.hostname ?? osHostname()
    if (owner.hostname === host && (owner.pid === pid || (this.deps.isAlive ?? pidAlive)(owner.pid))) return []
    // Decided before the record goes, so that a failure loses nothing.
    const jobs = pick(parsed.data)
    if (!jobs) return []
    // Claiming by rename means only one process reports the loss, however many open the session at once.
    const claimedFile = `${file}.claimed-${pid}`
    try {
      renameSync(file, claimedFile)
    } catch (error) {
      if (isMissing(error)) return []
      throw error
    }
    // Another process may have written its own file since the read.
    if (readFileSync(claimedFile, "utf8") !== raw) {
      this.putBack(claimedFile, file)
      return []
    }
    this.remove(claimedFile)
    return jobs
  }

  private putBack(claimedFile: string, file: string): void {
    try {
      linkSync(claimedFile, file)
    } catch (error) {
      // The owner has written it again meanwhile, and that one is newer.
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error
    }
    this.remove(claimedFile)
  }

  private write(sessionID: string, jobs: RunningJob[]): void {
    const root = this.deps.root ?? runningJobsRoot()
    const file = this.path(sessionID)
    const record: RunningJobsRecord = {
      version: 1,
      sessionId: sessionID,
      owner: { pid: this.deps.pid ?? process.pid, hostname: this.deps.hostname ?? osHostname() },
      updatedAt: new Date((this.deps.now ?? Date.now)()).toISOString(),
      jobs,
    }
    try {
      mkdirSync(root, { recursive: true, mode: 0o700 })
      const temporary = `${file}.${process.pid}.tmp`
      writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 })
      renameSync(temporary, file)
    } catch (error) {
      log("[running-jobs] Could not write a session's unfinished jobs:", { sessionID, error: String(error) })
    }
  }

  private remove(file: string): void {
    try {
      unlinkSync(file)
    } catch (error) {
      if (!isMissing(error)) log("[running-jobs] Could not remove a jobs file:", { file, error: String(error) })
    }
  }
}

/**
 * The session an `opencode -s <id>` / `--session <id>` process opened, which it claims as soon as it starts. None with
 * `--fork`, which opens a copy. Everything from `--prompt` on is ignored: a command line read from `ps` has no quotes,
 * so the prompt's own words would pass for arguments.
 */
export function sessionFromArgv(commandLine: readonly string[]): string | undefined {
  const prompt = commandLine.findIndex((arg) => arg === "--prompt" || arg.startsWith("--prompt="))
  const argv = prompt < 0 ? commandLine : commandLine.slice(0, prompt)
  if (argv.includes("--fork")) return undefined
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "-s" || arg === "--session") {
      const next = argv[index + 1]
      return next && next.startsWith("ses_") ? next : undefined
    }
    if (arg?.startsWith("--session=")) {
      const value = arg.slice("--session=".length)
      return value.startsWith("ses_") ? value : undefined
    }
  }
  return undefined
}

/**
 * The process's own command line. A plugin can run in a worker thread (opencode's TUI runs its server in one), whose
 * `process.argv` is the worker script's, so the `-s <session>` the tab was started with is only in the process's.
 */
function processCommandLine(): string[] | undefined {
  try {
    const raw = readFileSync("/proc/self/cmdline", "utf8")
    return raw.split("\0").filter((arg) => arg.length > 0)
  } catch (error) {
    if (!(error instanceof Error)) throw error
  }
  try {
    return execFileSync("ps", ["-o", "args=", "-p", String(process.pid)], { encoding: "utf8" })
      .trim()
      .split(/\s+/)
  } catch (error) {
    log("[running-jobs] Could not read this process's command line:", { error: String(error) })
    return undefined
  }
}

/** The session this process was opened on: from its own argv, else from the process command line. */
export function openedSession(
  argv: readonly string[] = process.argv,
  commandLine: () => readonly string[] | undefined = processCommandLine,
): string | undefined {
  return sessionFromArgv(argv) ?? sessionFromArgv(commandLine() ?? [])
}
