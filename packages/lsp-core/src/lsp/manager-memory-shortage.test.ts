import { describe, expect, it } from "bun:test"

import { RECENTLY_USED_MS } from "./constants.js"
import { gatedManager, REAPER_INTERVAL_MS, SERVER } from "./manager-test-support.js"

/** A manager whose servers take `sizes[root]` MB, on a machine that is short of memory while `machine.short`. */
async function managerWith(sizes: Readonly<Record<string, number>>, short = true) {
  const machine = { short }
  const log: string[] = []
  const asked: number[] = []
  const roots = Object.keys(sizes)
  const gated = gatedManager({
    idleTimeoutMs: Number.POSITIVE_INFINITY,
    log: (line) => log.push(line),
    memoryOf: async (pids) =>
      new Map(pids.flatMap((pid) => (sizes[roots[pid - 1] ?? ""] ? [[pid, sizes[roots[pid - 1] ?? ""] ?? 0]] : []))),
    shortageCheck: async () => {
      asked.push(gated.manager.clientCount())
      return machine.short ? "memory pressure is 2" : undefined
    },
  })
  const { manager, clock } = gated
  for (const root of roots) {
    await manager.getClient(root, SERVER)
    manager.releaseClient(root, SERVER)
  }
  const remaining = () => manager.getSnapshot().map(({ root }) => root)
  /** One round of the manager, to its end: everything it waits for here is a settled promise. */
  const round = async () => {
    clock.advanceBy(REAPER_INTERVAL_MS)
    // The first phase is over when a server was chosen, the second one when it was killed.
    for (let phase = 0; phase < 2; phase += 1) await new Promise((resolve) => setImmediate(resolve))
  }
  return { ...gated, machine, log, asked, remaining, round }
}

describe("LspManager when the machine is short of memory", () => {
  it("#given idle servers #when memory is short #then one goes per round, the largest first", async () => {
    const { manager, clock, log, remaining, round } = await managerWith({
      "/small": 200,
      "/large": 3900,
      "/unknown": 0,
    })
    clock.advanceBy(RECENTLY_USED_MS)
    await round()
    expect(remaining()).toEqual(["/small", "/unknown"])
    expect(log).toHaveLength(1)
    for (const part of ["of /large ", "3900 MB", "memory pressure is 2"]) expect(log[0]).toContain(part)

    await round()
    await round()
    expect(remaining()).toEqual([])
    await manager.stopAll()
  })

  it("#given a pressure that is over #when the next round comes #then the other servers stay", async () => {
    const { manager, clock, machine, remaining, round } = await managerWith({ "/small": 200, "/large": 3900 })
    clock.advanceBy(RECENTLY_USED_MS)
    await round()
    machine.short = false
    await round()
    expect(remaining()).toEqual(["/small"])
    await manager.stopAll()
  })

  it("#given only servers that are busy or were used just now #when memory is short #then nobody is asked and all stay", async () => {
    const { manager, clock, asked, remaining, round } = await managerWith({ "/busy": 3000, "/recent": 3000 })
    await manager.getClient("/busy", SERVER)
    clock.advanceBy(RECENTLY_USED_MS)
    await manager.getClient("/recent", SERVER)
    manager.releaseClient("/recent", SERVER)
    asked.length = 0
    await round()
    expect(asked).toEqual([])
    expect(remaining()).toEqual(["/busy", "/recent"])
    await manager.stopAll()
  })
})
