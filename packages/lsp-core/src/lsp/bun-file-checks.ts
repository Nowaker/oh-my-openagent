import { dirname, extname } from "node:path"

import { canonicalizeExistingOrNearestAncestor } from "../request-context.js"
import { parseBunCheckReport } from "./bun-command-output.js"
import {
  type BunCommandRun,
  type BunProjectChecksOptions,
  findBunProjectRoot,
  resolveBunProjectCommand,
  runBunCommand,
} from "./bun-project-checks.js"
import type { LspDiagnosticsResult } from "./client.js"
import { formatDiagnostic } from "./formatters.js"
import { type MemoryCheck, memoryCheckFromEnvironment } from "./memory-check.js"
import { realTimerProvider, type TimerProvider } from "./timer-provider.js"
import { TYPED_EXTENSIONS } from "./unconfirmed.js"

/** What goes in front of the `bun check` a caller is told to run itself, such as a command that waits for a free slot. */
export const CHECK_COMMAND_PREFIX_ENV = "OMO_LSP_DAEMON_CHECK_COMMAND_PREFIX"
/** A run takes 1-2 s on a repository of 3000 files; one that needs this long is on a machine that is swapping. */
export const FILE_CHECK_RUN_TIMEOUT_MS = 12_000
/** From the call to its answer, waiting for other runs included. Below the daemon's 30 s request limit. */
export const FILE_CHECK_CALL_TIMEOUT_MS = 20_000

export interface BunFileCheckTarget {
  readonly bunPath: string
  /** The Bun project the file is in, where `bun check` runs. */
  readonly root: string
  readonly filePath: string
}

export interface BunFileChecksOptions {
  readonly timers?: TimerProvider
  /** Asked before each run; defaults to the command the environment names, if any. */
  readonly memoryCheck?: MemoryCheck
  readonly run?: typeof runBunCommand
}

interface PendingCheck extends BunFileCheckTarget {
  /** Files with the same group can share one run. */
  readonly group: string
  /** A shared run did not show that this file was checked. */
  alone: boolean
  settled: boolean
  readonly resolve: (result: LspDiagnosticsResult) => void
  readonly reject: (error: unknown) => void
}

/** What `bun check` needs to check this one file, or undefined when it is not for `bun check`: see `resolveBunProjectCommand`. */
export async function bunFileCheckTarget(
  filePath: string,
  options: BunProjectChecksOptions = {},
): Promise<BunFileCheckTarget | undefined> {
  if (!TYPED_EXTENSIONS.has(extname(filePath))) return undefined
  const root = findBunProjectRoot(dirname(filePath), options.homeDir)
  if (root === undefined) return undefined
  const bunPath = await resolveBunProjectCommand("check", root, options)
  return bunPath === undefined ? undefined : { bunPath, root, filePath }
}

const isDeclarationFile = (filePath: string): boolean => /\.d\.(ts|mts|cts)$/.test(filePath)

function checkArguments(files: readonly string[]): string[] {
  // With `skipLibCheck`, `bun check` calls a declaration file clean without looking at it.
  const declarations = files.some(isDeclarationFile) ? ["--skipLibCheck=false"] : []
  return ["check", "--no-pretty", ...declarations, ...files]
}

function runInstead(reason: string, filePath: string): string {
  const prefix = process.env[CHECK_COMMAND_PREFIX_ENV]
  const file = /^[\w@%+=:,./-]+$/.test(filePath) ? filePath : `'${filePath.replace(/'/g, "'\\''")}'`
  return `${reason} Run \`${prefix ? `${prefix} ` : ""}bun check --no-script ${file}\` instead.`
}

/**
 * What a run over `fileCount` files says about one of them. `bun check` checks the types of no file at
 * all while one that it read has a syntax error, and says how many files it did check.
 */
function resultFor(
  run: BunCommandRun,
  { root, filePath }: BunFileCheckTarget,
  fileCount: number,
): LspDiagnosticsResult {
  const { diagnostics, projectErrors } = parseBunCheckReport(run.stdout, root)
  const canonicalPath = canonicalizeExistingOrNearestAncestor(filePath)
  const isOwn = (file: string) => canonicalizeExistingOrNearestAncestor(file) === canonicalPath
  const items = diagnostics.filter(({ file }) => isOwn(file)).map(({ diagnostic }) => diagnostic)
  const stopped = /^note: Stopped before type checking /m.test(run.stderr)
  if (items.length > 0) {
    return stopped ? { items, notChecked: "Its types are checked once the syntax errors are fixed." } : { items }
  }

  const blocking = [
    ...projectErrors,
    ...diagnostics
      .filter(({ file }) => stopped || file.endsWith(".json"))
      .map(({ file, diagnostic }) => `${file}: ${formatDiagnostic(diagnostic)}`),
  ]
  if (blocking.length > 0) return { items, notChecked: `bun check could not check it because of ${blocking[0]}` }
  const checkedFiles = /(?:checked|No type errors in) ([\d,]+) files?/.exec(run.stderr)?.[1]?.replaceAll(",", "")
  if ((run.exitCode === 0 || run.exitCode === 1) && !stopped && Number(checkedFiles ?? 0) >= fileCount) return { items }
  const lastWords = run.stderr.trim().split(/\r?\n/)[0]
  return { items, notChecked: `bun check did not check it (exit ${run.exitCode ?? "signal"}): ${lastWords}` }
}

/**
 * Checks single files with `bun check`, one run at a time however many callers there are: a run takes up
 * to 2 GB. What is asked for during a run goes into the next one together, project by project. A run ends
 * with its last caller, so none is left behind.
 */
export class BunFileChecks {
  private waiting: PendingCheck[] = []
  private current: { readonly batch: readonly PendingCheck[]; readonly stop: AbortController } | undefined
  private busy = false
  private readonly timers: TimerProvider
  private readonly memoryCheck: MemoryCheck | undefined
  private readonly run: typeof runBunCommand

  constructor(options: BunFileChecksOptions = {}) {
    this.timers = options.timers ?? realTimerProvider
    this.memoryCheck = options.memoryCheck ?? memoryCheckFromEnvironment()
    this.run = options.run ?? runBunCommand
  }

  check(target: BunFileCheckTarget, signal?: AbortSignal): Promise<LspDiagnosticsResult> {
    signal?.throwIfAborted()
    return new Promise((resolve, reject) => {
      const settle = (answer: () => void): void => {
        if (pending.settled) return
        pending.settled = true
        this.timers.clearTimeout(timeout)
        signal?.removeEventListener("abort", onAbort)
        answer()
        this.waiting = this.waiting.filter((other) => other !== pending)
        if (this.current?.batch.every((other) => other.settled)) this.current.stop.abort()
      }
      const pending: PendingCheck = {
        ...target,
        group: JSON.stringify([target.bunPath, target.root, isDeclarationFile(target.filePath)]),
        alone: false,
        settled: false,
        resolve: (result) => settle(() => resolve(result)),
        reject: (error) => settle(() => reject(error)),
      }
      const onAbort = (): void => pending.reject(signal?.reason)
      const timeout = this.timers.setTimeout(
        () => this.giveUp([pending], `no answer from bun check within ${FILE_CHECK_CALL_TIMEOUT_MS / 1000}s.`),
        FILE_CHECK_CALL_TIMEOUT_MS,
      )
      signal?.addEventListener("abort", onAbort, { once: true })
      this.waiting.push(pending)
      void this.work()
    })
  }

  private giveUp(checks: readonly PendingCheck[], reason: string): void {
    for (const check of checks) check.resolve({ items: [], notChecked: runInstead(reason, check.filePath) })
  }

  private async work(): Promise<void> {
    if (this.busy) return
    this.busy = true
    for (let first = this.waiting[0]; first !== undefined; first = this.waiting[0]) await this.runNext(first)
    this.busy = false
  }

  /** One run for `first` and all that can share it, those that arrive while the memory check answers included. */
  private async runNext(first: PendingCheck): Promise<void> {
    const { bunPath, root, group, alone } = first
    const refusal = await this.memoryCheck?.(root, [bunPath, ...checkArguments([first.filePath])])
    const batch = this.waiting.filter((other) => (alone ? other === first : other.group === group && !other.alone))
    if (refusal !== undefined) this.giveUp(batch, refusal)
    this.waiting = this.waiting.filter((other) => !batch.includes(other))
    if (batch.every((check) => check.settled)) return

    const stop = new AbortController()
    this.current = { batch, stop }
    const timeout = this.timers.setTimeout(
      () => this.giveUp(batch, `bun check did not finish within ${FILE_CHECK_RUN_TIMEOUT_MS / 1000}s.`),
      FILE_CHECK_RUN_TIMEOUT_MS,
    )
    try {
      const files = [...new Set(batch.map(({ filePath }) => filePath))]
      const run = await this.run(bunPath, checkArguments(files), root, stop.signal)
      const results = batch.map((check) => ({ check, result: resultFor(run, check, files.length) }))
      // Without the files whose syntax errors stopped this run, the next one may check the others together.
      const stoppedByOwn = results.some(({ result }) => result.notChecked !== undefined && result.items.length > 0)
      const again: PendingCheck[] = []
      for (const { check, result } of results) {
        if (result.notChecked === undefined || result.items.length > 0 || files.length === 1) check.resolve(result)
        else if (!check.settled) {
          check.alone = !stoppedByOwn
          again.push(check)
        }
      }
      this.waiting.unshift(...again)
    } catch (error) {
      for (const check of batch) check.reject(error)
    } finally {
      this.timers.clearTimeout(timeout)
      this.current = undefined
    }
  }
}
