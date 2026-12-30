import { spawn as runtimeSpawn } from "../../shared/bun-spawn-shim"
import { openCodeShellArgv, openCodeShellTypeResolver } from "../../shared/opencode-shell"

export type TimerHandle = ReturnType<typeof setTimeout> | number

export interface SpawnDeps {
  spawn?: SpawnFunction
  /** Shell that runs the command; defaults to the one OpenCode's bash tool runs. */
  shell?: string
  setTimer: (fn: () => void, ms: number) => TimerHandle
  clearTimer: (handle: TimerHandle) => void
}

export interface MonitoredProcess {
  kill(signal?: NodeJS.Signals): void
  exited: Promise<{ code: number | null; signal: string | null }>
  /** Real child settlement, separate from the watchdog's early SIGALRM report. */
  readonly reaped: Promise<void>
  stdout: ReadableStream<Uint8Array>
  stderr: ReadableStream<Uint8Array>
}

type ExitResult = { code: number | null; signal: string | null }
interface SpawnedMonitorProcess {
  readonly exited: Promise<number>
  readonly stdout: ReadableStream<Uint8Array>
  readonly stderr: ReadableStream<Uint8Array>
  readonly pid?: number
  readonly signalCode?: NodeJS.Signals | null
}

type SpawnFunction = (
  argv: readonly string[],
  options: {
    readonly cwd?: string
    readonly env?: Record<string, string>
    readonly detached: boolean
    readonly stdin: "ignore"
    readonly stdout: "pipe"
    readonly stderr: "pipe"
  },
) => SpawnedMonitorProcess

const KILL_GRACE_MS = 5_000
/** How soon a runtime limit that could not take effect is tried again. */
const EXPIRY_RETRY_MS = 10_000

/** The exit signal a monitor reports when its runtime limit, not its source, ended it. */
export const MONITOR_EXPIRED_SIGNAL = "SIGALRM"

function killProcessGroup(pid: number, signal: NodeJS.Signals | 0): void {
  try {
    process.kill(-pid, signal)
  } catch (error) {
    void error
  }
}

function spawnDetachedProcess(
  argv: readonly string[],
  opts: { cwd?: string; env?: Record<string, string> },
  spawn: SpawnFunction,
): SpawnedMonitorProcess {
  return spawn(argv, {
    cwd: opts.cwd,
    env: opts.env,
    detached: true,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
}

export function spawnMonitoredProcess(
  opts: {
    command: string
    /** Follows a command that already runs, instead of starting it. */
    attach?: readonly string[]
    cwd?: string
    env?: Record<string, string>
    maxRuntimeMs: number
    /** Right before its runtime limit ends it. When this throws, the process goes on and the limit is tried again. */
    onExpired?: () => void
  },
  deps: SpawnDeps,
): MonitoredProcess {
  if (opts.command.trim() === "") {
    throw new Error("Cannot spawn an empty monitor command")
  }
  // A monitor command is shell code (pipes, loops, `&&`), so it runs through a shell, the one bash runs.
  const argv = opts.attach ?? openCodeShellArgv(deps.shell ?? openCodeShellTypeResolver.resolveShellPath(), opts.command)

  let subprocess: SpawnedMonitorProcess
  let actualExited = false
  let publicExitSettled = false
  let watchdogTimer: TimerHandle | undefined
  let graceTimer: TimerHandle | undefined
  let resolvePublicExit: (result: ExitResult) => void = () => {}

  const publicExit = new Promise<ExitResult>((resolve) => {
    resolvePublicExit = resolve
  })

  function clearWatchdog(): void {
    if (watchdogTimer !== undefined) {
      deps.clearTimer(watchdogTimer)
      watchdogTimer = undefined
    }
  }

  function clearGraceTimer(): void {
    if (graceTimer !== undefined) {
      deps.clearTimer(graceTimer)
      graceTimer = undefined
    }
  }

  function settlePublicExit(result: ExitResult): void {
    if (publicExitSettled) return
    publicExitSettled = true
    resolvePublicExit(result)
  }

  function kill(signal: NodeJS.Signals = "SIGTERM"): void {
    if (actualExited) return

    if (subprocess.pid !== undefined) {
      killProcessGroup(subprocess.pid, signal)
    }
    if (graceTimer === undefined) {
      const escalate = () => {
        if (!actualExited && subprocess.pid !== undefined) killProcessGroup(subprocess.pid, "SIGKILL")
      }
      try {
        graceTimer = deps.setTimer(escalate, KILL_GRACE_MS)
      } catch (error) {
        escalate()
        throw error
      }
    }
  }

  // Arm before spawn so a timer setup failure cannot strand a child without a receipt.
  // An infinite or non-positive runtime means the process runs until its source ends or it is stopped.
  function armWatchdog(ms: number): void {
    watchdogTimer = deps.setTimer(() => {
      clearWatchdog()
      try {
        opts.onExpired?.()
      } catch (error) {
        void error
        armWatchdog(EXPIRY_RETRY_MS)
        return
      }
      kill("SIGTERM")
      settlePublicExit({ code: null, signal: MONITOR_EXPIRED_SIGNAL })
    }, ms)
  }
  if (Number.isFinite(opts.maxRuntimeMs) && opts.maxRuntimeMs > 0) armWatchdog(opts.maxRuntimeMs)

  try {
    subprocess = spawnDetachedProcess(argv, opts, deps.spawn ?? runtimeSpawn)
  } catch (error) {
    clearWatchdog()
    throw error
  }

  function finish(result: ExitResult): void {
    actualExited = true
    clearWatchdog()
    clearGraceTimer()
    settlePublicExit(result)
  }

  const reaped = subprocess.exited.then(
    (code) => finish({ code, signal: subprocess.signalCode ?? null }),
    (error) => {
      finish({ code: null, signal: null })
      // A failed spawn without a PID leaves no child; an error for a known PID is not a reap receipt.
      if (subprocess.pid !== undefined) throw error
    },
  )

  return {
    kill,
    exited: publicExit,
    reaped,
    stdout: subprocess.stdout,
    stderr: subprocess.stderr,
  }
}
