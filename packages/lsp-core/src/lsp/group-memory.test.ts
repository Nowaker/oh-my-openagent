import { describe, expect, it } from "bun:test"
import { spawn } from "node:child_process"
import { once } from "node:events"

import { groupMemoryMb } from "./group-memory.js"

describe("groupMemoryMb", () => {
  it.skipIf(process.platform === "win32")(
    "#given a running group and one that has ended #when measured #then only the running one has a size",
    async () => {
      const script = "process.stdout.write('up'); setInterval(() => {}, 1000)"
      const child = spawn(process.execPath, ["-e", script], { detached: true, stdio: ["ignore", "pipe", "ignore"] })
      const pid = child.pid ?? 0
      const closed = once(child, "close")
      await once(child.stdout, "data")
      try {
        expect((await groupMemoryMb([pid])).get(pid)).toBeGreaterThan(1)
      } finally {
        child.kill("SIGKILL")
        await closed
      }
      expect((await groupMemoryMb([pid])).has(pid)).toBe(false)
    },
  )
})
