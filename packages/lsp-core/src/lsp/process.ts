import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"

import { reportBestEffortCleanupError } from "./cleanup-errors.js"
import { LspInvalidPathError, LspProcessSpawnError } from "./errors.js"

export interface SpawnedProcess {
  stdin: NodeJS.WritableStream
  stdout: NodeJS.ReadableStream
  stderr: NodeJS.ReadableStream
  pid: number | undefined
  exitCode: number | null
  exited: Promise<number>
  kill(signal?: NodeJS.Signals): void
  /** Whether its process group is certainly still ours. Always false where that cannot be known. */
  ownsGroup(): boolean
  /** SIGKILL for the whole group, but only while it is certainly ours. False when it did not. See `reapingDone()`. */
  killOwnGroup(): boolean
  killed: boolean
}

export interface SpawnOptions {
  cwd: string
  env: Record<string, string | undefined>
}

export interface PreparedSpawnCommand {
  command: string
  args: string[]
  shell: false
}

function isMissingProcessError(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) return false
  return error.code === "ESRCH"
}

function reportKillError(context: string, error: unknown): void {
  if (!isMissingProcessError(error)) {
    reportBestEffortCleanupError(context, error)
  }
}

export function validateCwd(cwd: string): { valid: boolean; error?: string } {
  try {
    if (!existsSync(cwd)) {
      return { valid: false, error: `Working directory does not exist: ${cwd}` }
    }
    const stats = statSync(cwd)
    if (!stats.isDirectory()) {
      return { valid: false, error: `Path is not a directory: ${cwd}` }
    }
    return { valid: true }
  } catch (err) {
    return {
      valid: false,
      error: `Cannot access working directory: ${cwd} (${err instanceof Error ? err.message : String(err)})`,
    }
  }
}

// The child's pipes outlive every JsonRpcConnection that borrows them: a
// connection detaches its listeners on dispose, yet a write issued before
// dispose can still fail later (on Windows a closed pipe reports EPIPE
// asynchronously). An 'error' event with no listener is raised as an unhandled
// error, so each pipe keeps this guard for its whole life. It reports only when
// no other owner is listening, so an attached connection keeps sole reporting.
function guardPipeErrors(stream: NodeJS.EventEmitter, pipe: string): void {
  stream.on("error", (error: Error) => {
    if (stream.listenerCount("error") > 1) return
    reportBestEffortCleanupError(`server ${pipe}`, error)
  })
}

/**
 * Whether an exit code that is not set proves that the child was not reaped. Until then nobody else can get its
 * pid or its group. Node reaps on its event loop and sets the code of every child it reaped in the same phase.
 * Bun can reap on another thread, before JavaScript hears of it.
 */
const EXIT_IS_SEEN_AT_ONCE = process.platform !== "win32" && process.versions["bun"] === undefined

/**
 * Resolves in a phase of the event loop in which nothing is reaped. Only then an exit code that is not set is
 * the proof: within another child's exit event a server may be reaped already with its code still unset.
 */
export function reapingDone(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function wrap(proc: ChildProcess, scratch: string): SpawnedProcess {
  const exitedPromise = new Promise<number>((resolve) => {
    let spawnFailed = false
    proc.once("error", () => {
      spawnFailed = true
    })
    proc.once("close", (code) => {
      try {
        rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
      } catch (error) {
        reportBestEffortCleanupError("server scratch removal", error)
      }
      resolve(spawnFailed ? 1 : (code ?? 0))
    })
  })

  if (!proc.stdin || !proc.stdout || !proc.stderr) {
    throw new LspProcessSpawnError("Spawned process is missing one of stdin/stdout/stderr pipes")
  }
  guardPipeErrors(proc.stdin, "stdin")
  guardPipeErrors(proc.stdout, "stdout")
  guardPipeErrors(proc.stderr, "stderr")

  const ownsGroup = () =>
    EXIT_IS_SEEN_AT_ONCE && proc.pid !== undefined && proc.exitCode === null && proc.signalCode === null

  return {
    stdin: proc.stdin,
    stdout: proc.stdout,
    stderr: proc.stderr,
    get pid() {
      return proc.pid ?? undefined
    },
    get exitCode() {
      return proc.exitCode
    },
    get killed() {
      return proc.killed
    },
    exited: exitedPromise,
    kill(signal?: NodeJS.Signals) {
      killProcessTree(proc, signal ?? "SIGTERM")
    },
    ownsGroup,
    killOwnGroup() {
      if (!ownsGroup() || proc.pid === undefined) return false
      try {
        return process.kill(-proc.pid, "SIGKILL")
      } catch (error) {
        reportKillError("own process group kill", error)
        return false
      }
    },
  }
}

export function killProcessTree(proc: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform === "win32" && proc.pid) {
    const result = spawnSync("taskkill", ["/pid", String(proc.pid), "/f", "/t"], {
      stdio: "ignore",
      timeout: 2_000,
      windowsHide: true,
    })
    if (!result.error && result.status === 0) return
    if (result.error) reportKillError("windows process tree kill", result.error)
  }

  if (process.platform !== "win32" && proc.pid) {
    try {
      process.kill(-proc.pid, signal)
      return
    } catch (error) {
      reportKillError("process group kill", error)
    }
  }

  try {
    proc.kill(signal)
  } catch (error) {
    reportKillError("process kill", error)
  }
}

function isWindowsShellShim(command: string): boolean {
  const lowerCommand = command.toLowerCase()
  return lowerCommand.endsWith(".cmd") || lowerCommand.endsWith(".bat")
}

function splitPath(pathValue: string, platform: NodeJS.Platform): string[] {
  const separator = platform === "win32" ? ";" : delimiter
  return pathValue.split(separator).filter(Boolean)
}

function getWindowsPathExtensions(env: Record<string, string | undefined>): string[] {
  const rawExtensions = env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD"
  const extensions = rawExtensions
    .split(";")
    .map((extension) => extension.trim())
    .filter(Boolean)
    .map((extension) => (extension.startsWith(".") ? extension : `.${extension}`))
  return [...new Set([...extensions, ".exe", ".cmd", ".bat", ""])]
}

function resolveWindowsCommand(command: string, env: Record<string, string | undefined>): string {
  const hasPathSeparator = command.includes("/") || command.includes("\\")
  const pathValue = env["PATH"] ?? env["Path"] ?? ""
  const baseDirectories = hasPathSeparator ? [""] : splitPath(pathValue, "win32")
  const extensions = getWindowsPathExtensions(env)

  for (const baseDirectory of baseDirectories) {
    for (const extension of extensions) {
      const candidate = baseDirectory ? join(baseDirectory, `${command}${extension}`) : `${command}${extension}`
      if (existsSync(candidate)) return candidate
    }
  }

  return command
}

export function createSpawnCommand(
  command: string[],
  platform: NodeJS.Platform = process.platform,
  commandProcessor: string = process.env["ComSpec"] ?? "cmd.exe",
  env: Record<string, string | undefined> = process.env,
): PreparedSpawnCommand {
  const [cmd, ...args] = command
  if (!cmd) {
    throw new LspProcessSpawnError("[lsp] empty command")
  }

  if (platform !== "win32") {
    return { command: cmd, args, shell: false }
  }

  const resolvedCommand = resolveWindowsCommand(cmd, env)
  if (!isWindowsShellShim(resolvedCommand)) {
    return { command: resolvedCommand, args, shell: false }
  }

  return {
    command: commandProcessor,
    args: ["/d", "/s", "/c", resolvedCommand, ...args],
    shell: false,
  }
}

export function spawnProcess(command: string[], options: SpawnOptions): SpawnedProcess {
  const cwdValidation = validateCwd(options.cwd)
  if (!cwdValidation.valid) {
    throw new LspInvalidPathError(`[lsp] ${cwdValidation.error}`)
  }

  const [cmd] = command
  if (!cmd) {
    throw new LspProcessSpawnError("[lsp] empty command")
  }

  const preparedCommand = createSpawnCommand(
    command,
    process.platform,
    process.env["ComSpec"] ?? "cmd.exe",
    options.env,
  )
  const base =
    process.platform === "win32"
      ? options.env["TEMP"] || options.env["TMP"] || tmpdir()
      : options.env["TMPDIR"] || options.env["TMP"] || options.env["TEMP"] || tmpdir()
  // Servers can leave scratch behind on SIGTERM/SIGKILL. Own it until their pipes close,
  // rather than relying on each language server's shutdown handlers to remove it.
  const scratch = mkdtempSync(join(base, "omo-lsp-server-"))
  try {
    const proc = spawn(preparedCommand.command, preparedCommand.args, {
      cwd: options.cwd,
      env: { ...options.env, TMPDIR: scratch, TEMP: scratch, TMP: scratch },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: preparedCommand.shell,
      detached: process.platform !== "win32",
    })

    return wrap(proc, scratch)
  } catch (error) {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
    throw error
  }
}
