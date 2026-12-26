import { createHash } from "node:crypto"
import { readFileSync, statSync } from "node:fs"
import { dirname, extname } from "node:path"

import { provesEach, readBunCheckRun, resultForFile } from "./bun-check-run.js"
import {
  bunFor,
  type BunProjectChecksOptions,
  findBunProjectRoot,
  probeBunCommand,
  runBunCommand,
} from "./bun-project-checks.js"
import type { LspDiagnosticsResult } from "./client.js"
import { type MemoryCheck, memoryCheckFromEnvironment } from "./memory-check.js"
import { realTimerProvider, type TimerProvider } from "./timer-provider.js"
import { TYPED_EXTENSIONS } from "./unconfirmed.js"

/** What goes in front of the `bun check` a caller is told to run itself, such as a command that waits for a free slot. */
export const CHECK_COMMAND_PREFIX_ENV = "OMO_LSP_DAEMON_CHECK_COMMAND_PREFIX"
/** A run takes 1-3 s in opencode-tools; one that needs this long is on a machine that is swapping. */
export const FILE_CHECK_RUN_TIMEOUT_MS = 12_000
/** From the call to its answer, everything included. Below the daemon's 30 s request limit. */
export const FILE_CHECK_CALL_TIMEOUT_MS = 20_000

export interface BunFileChecksOptions {
  readonly timers?: TimerProvider
  /** Asked before each run; defaults to the command the environment names, if any. */
  readonly memoryCheck?: MemoryCheck
  readonly run?: typeof runBunCommand
  readonly hasCheck?: (bunPath: string, signal: AbortSignal) => Promise<boolean | undefined>
}

interface PendingCheck {
  readonly bunPath: string
  /** The Bun project the file is in, where `bun check` runs. */
  readonly root: string
  readonly filePath: string
  /** Files with the same group can share one run. */
  readonly group: string
  /** A shared run did not show that this file was checked. */
  alone: boolean
  /** The file was edited during a run. */
  edited: boolean
  settled: boolean
  readonly resolve: (result: LspDiagnosticsResult | undefined) => void
  readonly reject: (error: unknown) => void
}

const isDeclarationFile = (filePath: string): boolean => /\.d\.(ts|mts|cts)$/.test(filePath)

/** `noCheck` and, for declaration files, `skipLibCheck` make `bun check` call a file clean without looking at it. */
function checkArguments(files: readonly string[], options: readonly string[] = []): string[] {
  const declarations = files.some(isDeclarationFile) ? ["--skipLibCheck=false"] : []
  return ["check", "--no-script", "--no-pretty", "--noCheck=false", ...declarations, ...options, ...files]
}

function runInstead(reason: string, filePath: string): string {
  const prefix = process.env[CHECK_COMMAND_PREFIX_ENV]
  const file = /^[\w@%+=:,./-]+$/.test(filePath) ? filePath : `'${filePath.replace(/'/g, "'\\''")}'`
  return `${reason} Run \`${prefix ? `${prefix} ` : ""}bun check --no-script ${file}\` instead.`
}

/** The content of a file as it is now, or undefined when there is none. */
function contentOf(filePath: string): { readonly version: string; readonly uncheckedByItself: boolean } | undefined {
  try {
    const { size, mtimeMs } = statSync(filePath)
    const content = readFileSync(filePath)
    return {
      version: `${size}:${mtimeMs}:${createHash("sha256").update(content).digest("hex")}`,
      uncheckedByItself: /^\s*\/\/+\s*@ts-nocheck\b/m.test(content.toString("utf8")),
    }
  } catch {
    return undefined
  }
}

/**
 * Checks single files with `bun check`, one run at a time however many callers there are: a run takes up
 * to 2 GB. What is asked for during a run goes into the next one together, project by project. Whatever
 * runs for a call, the look for `check` and the memory check included, ends with its last caller.
 */
export class BunFileChecks {
  private waiting: PendingCheck[] = []
  /** What is running now, and for whom. */
  private current: { readonly callers: () => readonly PendingCheck[]; readonly stop: AbortController } | undefined
  private busy = false
  private readonly timers: TimerProvider
  private readonly memoryCheck: MemoryCheck | undefined
  private readonly run: typeof runBunCommand
  private readonly hasCheck: NonNullable<BunFileChecksOptions["hasCheck"]>

  constructor(options: BunFileChecksOptions = {}) {
    this.timers = options.timers ?? realTimerProvider
    this.memoryCheck = options.memoryCheck ?? memoryCheckFromEnvironment()
    this.run = options.run ?? runBunCommand
    this.hasCheck = options.hasCheck ?? ((bunPath, signal) => probeBunCommand(bunPath, "check", { signal }))
  }

  /** Undefined when the file is not for `bun check`: not TypeScript, not in a Bun project, or a bun without `check`. */
  check(
    filePath: string,
    options: BunProjectChecksOptions = {},
    signal?: AbortSignal,
  ): Promise<LspDiagnosticsResult | undefined> {
    signal?.throwIfAborted()
    if (!TYPED_EXTENSIONS.has(extname(filePath))) return Promise.resolve(undefined)
    const root = findBunProjectRoot(dirname(filePath), options.homeDir)
    const bunPath = root === undefined ? null : bunFor(root, options)
    if (root === undefined || bunPath === null) return Promise.resolve(undefined)
    return new Promise((resolve, reject) => {
      const settle = (answer: () => void): void => {
        if (pending.settled) return
        pending.settled = true
        this.timers.clearTimeout(timeout)
        signal?.removeEventListener("abort", onAbort)
        answer()
        this.waiting = this.waiting.filter((other) => other !== pending)
        if (this.current?.callers().every((other) => other.settled)) this.current.stop.abort()
      }
      const pending: PendingCheck = {
        bunPath,
        root,
        filePath,
        group: JSON.stringify([bunPath, root, isDeclarationFile(filePath)]),
        alone: false,
        edited: false,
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

  /** One run for `first` and all that can share it, those that arrive before it starts included. */
  private async runNext(first: PendingCheck): Promise<void> {
    const { bunPath, root } = first
    const sharers = () =>
      this.waiting.filter((other) => (first.alone ? other === first : other.group === first.group && !other.alone))
    const stop = new AbortController()
    this.current = { callers: sharers, stop }
    let batch: readonly PendingCheck[] = []
    let timeout: ReturnType<TimerProvider["setTimeout"]> | undefined
    try {
      const hasCheck = await this.hasCheck(bunPath, stop.signal)
      if (stop.signal.aborted) return
      if (hasCheck === undefined) return this.giveUp(sharers(), `${bunPath} did not say whether it has \`check\`.`)
      if (!hasCheck) return sharers().forEach((check) => check.resolve(undefined))
      const refusal = await this.memoryCheck?.(root, [bunPath, ...checkArguments([first.filePath])], stop.signal)
      if (stop.signal.aborted) return
      batch = sharers()
      if (refusal !== undefined) return this.giveUp(batch, refusal)
      this.waiting = this.waiting.filter((other) => !batch.includes(other))
      this.current = { callers: () => batch, stop }
      timeout = this.timers.setTimeout(
        () => this.giveUp(batch, `bun check did not finish within ${FILE_CHECK_RUN_TIMEOUT_MS / 1000}s.`),
        FILE_CHECK_RUN_TIMEOUT_MS,
      )
      await this.checkBatch(batch, bunPath, root, stop.signal)
    } catch (error) {
      for (const check of batch.length > 0 ? batch : sharers()) check.reject(error)
    } finally {
      if (timeout !== undefined) this.timers.clearTimeout(timeout)
      this.current = undefined
    }
  }

  private async checkBatch(batch: readonly PendingCheck[], bunPath: string, root: string, signal: AbortSignal) {
    const before = new Map(batch.map(({ filePath }) => [filePath, contentOf(filePath)]))
    const files = [...before].flatMap(([filePath, content]) => (content === undefined ? [] : [filePath]))
    const bunCheck = async (args: string[]) => readBunCheckRun(await this.run(bunPath, args, root, signal), root)

    // The proof first: the answer is then that of the last run, which has seen the imports as they are now.
    const checkable = files.length > 0 && provesEach(await bunCheck(checkArguments(files, ["--noResolve"])), files)
    const run = files.length === 0 ? undefined : await bunCheck(checkArguments(files))
    // The last run counts imports as well, so its count can only show that some file was left out.
    const proven = checkable && run !== undefined && run.checkedFiles >= files.length
    const results = new Map(files.flatMap((file) => (run === undefined ? [] : [[file, resultForFile(run, file)]])))

    // Without the files whose own errors stopped this run, the next one may check the others together.
    const stoppedByOwn = [...results.values()].some(
      (result) => result.notChecked !== undefined && result.items.length > 0,
    )
    const again: PendingCheck[] = []
    for (const check of batch) {
      const { filePath } = check
      const content = before.get(filePath)
      const result = results.get(filePath)
      if (content === undefined || result === undefined) {
        check.resolve({ items: [], notChecked: `there is no file ${filePath}.` })
      } else if (contentOf(filePath)?.version !== content.version) {
        if (check.edited)
          check.resolve({ items: [], notChecked: runInstead("it was edited during two checks.", filePath) })
        else {
          check.edited = true
          again.push(check)
        }
      } else if (result.items.length > 0) {
        check.resolve(result)
      } else if (result.notChecked === undefined && proven) {
        check.resolve(
          content.uncheckedByItself
            ? { items: [], notChecked: "it turns its own type check off with @ts-nocheck." }
            : result,
        )
      } else if (files.length === 1) {
        check.resolve({ items: [], notChecked: result.notChecked ?? "nothing shows that bun check checked it." })
      } else {
        check.alone = !stoppedByOwn
        again.push(check)
      }
    }
    this.waiting.unshift(...again.filter((check) => !check.settled))
  }
}
