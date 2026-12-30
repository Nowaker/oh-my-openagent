import { spawn, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "bun:test"

import { ControlledClock } from "./controlled-clock-test-support.js"
import {
  createMemoryCheck,
  createShortageCheck,
  MEMORY_CHECK_COMMAND_ENV,
  MEMORY_CHECK_MAX_OUTPUT_BYTES,
  MEMORY_CHECK_TIMEOUT_MS,
  memoryCheckFromEnvironment,
  shortageCheckFromEnvironment,
} from "./memory-check.js"

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function script(body: string): { readonly path: string; readonly directory: string } {
  const directory = mkdtempSync(join(tmpdir(), "lsp-memory-check-"))
  directories.push(directory)
  const path = join(directory, "check")
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return { path, directory }
}

const COMMAND = ["/project/node_modules/.bin/tsc", "--lsp", "--stdio"]

describe.skipIf(process.platform === "win32")("the memory check command", () => {
  it("#given exit 75 and a reason #when asked #then it refuses with that reason and was told the root and command", async () => {
    const { path, directory } = script(
      `printf '%s\\n' "$@" > "$(dirname "$0")/arguments"\nprintf '1.1 GB free,\\n3 GB needed\\n'\nexit 75`,
    )

    expect(await createMemoryCheck(path)("/project", COMMAND)).toBe("1.1 GB free, 3 GB needed")
    expect(readFileSync(join(directory, "arguments"), "utf8").trim().split("\n")).toEqual(["/project", ...COMMAND])
  })

  it("#given a command that finds memory short #when asked about it #then its reason comes back and it got one argument", async () => {
    const { path, directory } = script(
      `printf '%s\\n' "$@" > "$(dirname "$0")/arguments"\necho 'memory pressure is 2'\nexit 75`,
    )

    expect(await createShortageCheck(path)()).toBe("memory pressure is 2")
    expect(readFileSync(join(directory, "arguments"), "utf8")).toBe("--shortage\n")
  })

  it.each([
    ["exits 0", "echo fine"],
    ["fails with a message", "echo boom\nexit 1"],
    ["refuses without a reason", "exit 75"],
    ["refuses with too much output", `head -c ${MEMORY_CHECK_MAX_OUTPUT_BYTES + 1} /dev/zero | tr '\\0' x\nexit 75`],
  ])("#given a command that %s #when asked #then the start is allowed", async (_name, body) => {
    expect(await createMemoryCheck(script(body).path)("/project", COMMAND)).toBeUndefined()
  })

  it("#given a command that does not exist #when asked #then the start is allowed", async () => {
    const missing = join(script("exit 75").directory, "missing")
    expect(existsSync(missing)).toBe(false)
    expect(await createMemoryCheck(missing)("/project", COMMAND)).toBeUndefined()
  })

  it.each(["its time is up", "its caller leaves"])(
    "#given a command that hangs with a child of its own #when %s #then the start is allowed and both are ended",
    async (end) => {
      // given: both processes hold the pipe open, so its reader ends only once both are gone
      const { path, directory } = script(`exec 3> "$(dirname "$0")/alive"\nsleep 600 &\necho up >&3\nwait\nexit 75`)
      const pipe = join(directory, "alive")
      expect(spawnSync("mkfifo", [pipe]).status).toBe(0)
      const reader = spawn("cat", [pipe], { stdio: ["ignore", "pipe", "ignore"] })
      const readerEnded = new Promise<void>((resolve) => reader.once("close", () => resolve()))
      const bothRunning = new Promise<void>((resolve) => reader.stdout.once("data", () => resolve()))
      const clock = new ControlledClock()
      const caller = new AbortController()

      // when
      const answer = createMemoryCheck(path, clock)("/project", COMMAND, caller.signal)
      await bothRunning
      if (end === "its time is up") clock.advanceBy(MEMORY_CHECK_TIMEOUT_MS)
      else caller.abort()

      // then
      expect(await answer).toBeUndefined()
      await readerEnded
    },
  )
})

describe("memoryCheckFromEnvironment", () => {
  it("#given no command or an empty one #when read #then nothing is asked", () => {
    expect(memoryCheckFromEnvironment({})).toBeUndefined()
    expect(memoryCheckFromEnvironment({ [MEMORY_CHECK_COMMAND_ENV]: "" })).toBeUndefined()
    expect(shortageCheckFromEnvironment({ [MEMORY_CHECK_COMMAND_ENV]: "" })).toBeUndefined()
  })
})
