import { hostname as osHostname } from "node:os"
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"
import { getDataDir } from "../../shared/data-path"
import { log } from "../../shared/logger"
import type { RunningJob } from "./types"

export const RUNNING_JOBS_FLUSH_INTERVAL_MS = 1_000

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

export function runningJobsRoot(): string {
  return join(getDataDir(), "omo", "running-jobs")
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
  /** The same for a monitor. */
  readonly monitorRunsOn?: (id: string) => boolean | "unknown"
  /** This process now speaks for the session. */
  readonly onClaim?: (sessionID: string) => void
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
 * them, so they end with it, except a command or monitor marked `survivesRestart`. This ledger writes one file per
 * session that has unfinished jobs, which is what lets Vibeterm hold a restart of that session's tab, and what the next
 * process of the session reads to tell it which jobs were lost and how to resume them. The file stops changing once the
 * process shuts down, so jobs the shutdown itself ends stay recorded; a killed process leaves its last state.
 */
export class RunningJobsLedger {
  private readonly written = new Map<string, string>()
  private readonly claimed = new Set<string>()
  private readonly recoveries = new Map<string, Promise<void>>()
  private frozen = false
  private timer: ReturnType<typeof setInterval> | undefined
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
  }

  shutdown(): void {
    this.frozen = true
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    const startupClaim = this.startupClaim
    this.startupClaim = undefined
    if (startupClaim) {
      clearTimeout(startupClaim.timer)
      startupClaim.hold[Symbol.dispose]()
    }
  }

  flush(): void {
    if (this.frozen) return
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
    for (const [sessionID, jobs] of bySession) {
      // Refusal must also prevent replacing the earlier process's unclaimed record.
      if (!this.claimed.has(sessionID) && this.claim(sessionID, false) === false) continue
      const body = JSON.stringify(jobs)
      if (this.written.get(sessionID) === body) continue
      this.write(sessionID, jobs)
      this.written.set(sessionID, body)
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
    this.deps.onClaim?.(sessionID)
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

  private takeLost(sessionID: string): RunningJob[] {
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
    const lost = parsed.data.jobs.flatMap((job): RunningJob[] => {
      if (job.kind === "task") return job.runId === undefined ? [job] : []
      if (job.kind === "monitor") return job.survivesRestart || this.deps.monitorRunsOn?.(job.id) === true ? [] : [job]
      if (job.kind !== "bash") return [job]
      // Its mark can be missing: a process killed right after the start had no time to write it.
      const runsOn = job.survivesRestart || this.deps.runsOn?.(job.id)
      if (runsOn === "unknown") return [{ ...job, unchecked: true }]
      return runsOn ? [] : [job]
    })
    // Claiming by rename means only one process reports the loss, however many open the session at once.
    const claimedFile = `${file}.claimed-${pid}`
    try {
      renameSync(file, claimedFile)
    } catch (error) {
      if (isMissing(error)) return []
      throw error
    }
    this.remove(claimedFile)
    return lost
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
  // `opencode run` loads its plugins in the main thread, so its argv says it all; read from `ps`, the words of its
  // message would pass for arguments.
  const command = argv.slice(2).find((arg) => !arg.startsWith("-"))
  return sessionFromArgv(argv) ?? (command === "run" ? undefined : sessionFromArgv(commandLine() ?? []))
}
