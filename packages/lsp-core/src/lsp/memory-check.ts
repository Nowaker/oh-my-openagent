import { spawn, type ChildProcess } from "node:child_process"

import { createSpawnCommand, killProcessTree } from "./process.js"
import { realTimerProvider, type TimerProvider } from "./timer-provider.js"

/** Names one executable that is asked before a language server or `bun check` starts. Unset or empty: nothing is asked. */
export const MEMORY_CHECK_COMMAND_ENV = "OMO_LSP_DAEMON_MEMORY_CHECK_COMMAND"
/** The exit code that refuses a start (EX_TEMPFAIL). Any other one allows it, so a crash of the command never refuses. */
export const MEMORY_CHECK_REFUSED_EXIT_CODE = 75
/** Long enough for a machine under load, which is where the answer matters: there one took up to 4 s. */
export const MEMORY_CHECK_TIMEOUT_MS = 10_000
export const MEMORY_CHECK_MAX_OUTPUT_BYTES = 4_096

/** Why there is too little memory to start `command` for `root`, or undefined when it may start. Never rejects; `signal` ends the asking. */
export type MemoryCheck = (
  root: string,
  command: readonly string[],
  signal?: AbortSignal,
) => Promise<string | undefined>

/** Why the machine is so short of memory that an idle server should go, or undefined when it is not. Never rejects. */
export type ShortageCheck = (signal?: AbortSignal) => Promise<string | undefined>

/** The only argument of the question about a shortage. An executable that does not know it refuses nothing. */
export const SHORTAGE_ARGUMENT = "--shortage"

/**
 * Asks `executable`, called with the workspace root and then the command about to start. It refuses with
 * exit code 75 and the reason on stdout, which becomes one line. A missing, broken, silent, slow or
 * talkative executable refuses nothing; the last two are ended with everything they started.
 */
export function createMemoryCheck(executable: string, timers: TimerProvider = realTimerProvider): MemoryCheck {
  return (root, command, signal) => ask([executable, root, ...command], timers, signal)
}

/** Asks `executable` whether an idle server should go; the answer has the same form as the memory check's. */
export function createShortageCheck(executable: string, timers: TimerProvider = realTimerProvider): ShortageCheck {
  return (signal) => ask([executable, SHORTAGE_ARGUMENT], timers, signal)
}

function ask(question: string[], timers: TimerProvider, signal: AbortSignal | undefined): Promise<string | undefined> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(undefined)
      return
    }
    let child: ChildProcess
    try {
      const prepared = createSpawnCommand(question)
      child = spawn(prepared.command, prepared.args, {
        stdio: ["ignore", "pipe", "ignore"],
        shell: prepared.shell,
        windowsHide: true,
        detached: process.platform !== "win32",
      })
    } catch {
      // An executable or argument that spawn itself rejects, such as one with a NUL byte.
      resolve(undefined)
      return
    }
    const answer = (reason: string | undefined) => {
      timers.clearTimeout(timer)
      signal?.removeEventListener("abort", end)
      resolve(reason)
    }
    const allow = () => answer(undefined)
    const end = () => {
      // Closed first, so output that is still buffered does not end it a second time.
      child.stdout?.destroy()
      killProcessTree(child, "SIGKILL")
      allow()
    }
    const timer = timers.setTimeout(end, MEMORY_CHECK_TIMEOUT_MS)
    signal?.addEventListener("abort", end, { once: true })
    const output: Buffer[] = []
    let outputBytes = 0
    child.stdout?.on("data", (chunk: Buffer) => {
      outputBytes += chunk.length
      if (outputBytes > MEMORY_CHECK_MAX_OUTPUT_BYTES) end()
      else output.push(chunk)
    })
    child.stdout?.on("error", allow)
    child.once("error", allow)
    child.once("close", (exitCode) => {
      const reason = Buffer.concat(output).toString("utf8").replace(/\s+/g, " ").trim()
      answer(exitCode === MEMORY_CHECK_REFUSED_EXIT_CODE && reason.length > 0 ? reason : undefined)
    })
  })
}

export function shortageCheckFromEnvironment(env: NodeJS.ProcessEnv = process.env): ShortageCheck | undefined {
  const executable = env[MEMORY_CHECK_COMMAND_ENV]
  return executable ? createShortageCheck(executable) : undefined
}

export function memoryCheckFromEnvironment(env: NodeJS.ProcessEnv = process.env): MemoryCheck | undefined {
  const executable = env[MEMORY_CHECK_COMMAND_ENV]
  return executable ? createMemoryCheck(executable) : undefined
}
