import { describe, expect, it } from "bun:test"

import type { LspClient } from "./client.js"
import { RECENTLY_USED_MS, START_DECISION_MS } from "./constants.js"
import { LspStartRefusedError } from "./errors.js"
import { afterMicrotasks, type GatedManagerOptions, gatedManager, SERVER, settle } from "./manager-test-support.js"

const OTHER_SERVER = { ...SERVER, command: ["other-ts-ls"] }
/** What the resolution makes of a command of the user's own: the name is ours, the program is not known. */
const OWN_COMMAND = { id: "typescript", command: ["my-own-server"], extensions: [".ts"], priority: 1 }
const REFUSAL = "1.1 GB free"

/** Answers one call of the memory check; `nth` counts from 1. */
type Answer = (nth: number, signal: AbortSignal | undefined) => Promise<string | undefined>

/** A manager with an idle server of /a, on a machine with room for `room.servers`; one that is still ending takes its room as well. */
async function crowdedManager(options: GatedManagerOptions = {}, unusedMs = RECENTLY_USED_MS) {
  const room = { servers: 1 }
  const asked: string[] = []
  const log: string[] = []
  const custom: { answer?: Answer } = {}
  const gated = gatedManager({
    ...options,
    idleTimeoutMs: Number.POSITIVE_INFINITY,
    log: (line) => log.push(line),
    memoryCheck: async (root, _command, signal) => {
      asked.push(root)
      if (custom.answer) return custom.answer(asked.length, signal)
      return gated.clients.filter((client) => client.isAlive()).length < room.servers ? undefined : REFUSAL
    },
  })
  const { manager, clients, clock } = gated
  await manager.getClient("/a", SERVER)
  manager.releaseClient("/a", SERVER)
  clock.advanceBy(unusedMs)
  asked.length = 0
  const start = (root: string, signal?: AbortSignal) => manager.getClient(root, SERVER, signal)
  const roots = () => manager.getSnapshot().map(({ root }) => root)
  const finish = async () => {
    for (const client of clients) {
      client.started.open()
      client.stopped.open()
    }
    await manager.stopAll()
  }
  return { ...gated, room, asked, log, custom, start, roots, finish }
}

function deferred<T>() {
  return Promise.withResolvers<T>()
}

describe("LspManager when a start is refused for memory", () => {
  it("#given another worktree's server unused for two minutes #when a start is refused #then that one ends at once, and only then is it asked again", async () => {
    const { clients, asked, start, roots, finish } = await crowdedManager({ holdStops: true })

    const starting = start("/b")
    await clients[0]?.ending.promise
    expect(clients[0]?.endAtOnceCount).toBe(1)
    expect(asked).toEqual(["/b"])

    clients[0]?.stopped.open()
    await starting
    expect(asked).toEqual(["/b", "/b"])
    expect(roots()).toEqual(["/b"])
    await finish()
  })

  it("#given an idle server that was used a moment less than two minutes ago #when a start is refused #then it stays", async () => {
    const { clients, asked, start, finish } = await crowdedManager({}, RECENTLY_USED_MS - 1)

    const { error } = await settle(start("/b"))

    expect(error).toBeInstanceOf(LspStartRefusedError)
    expect(String(error)).toContain(REFUSAL)
    expect(clients.map((client) => client.stopCount)).toEqual([0])
    expect(asked).toEqual(["/b"])
    await finish()
  })

  it("#given a server that is busy, one that is dead, one of the same worktree and one with a command of the user's own #when a start is refused #then none of them is ended", async () => {
    const { manager, clients, clock, room, start, finish } = await crowdedManager()
    room.servers = 9
    await start("/busy")
    await manager.getClient("/b", OTHER_SERVER)
    manager.releaseClient("/b", OTHER_SERVER)
    await manager.getClient("/own", OWN_COMMAND)
    manager.releaseClient("/own", OWN_COMMAND)
    clock.advanceBy(RECENTLY_USED_MS)
    clients[0]?.die("crash")
    room.servers = 0

    expect((await settle(start("/b"))).error).toBeInstanceOf(LspStartRefusedError)
    expect(clients.map((client) => client.stopCount)).toEqual([0, 0, 0, 0])
    await finish()
  })

  it("#given an idle server that is asked for during the memory check #when the start is refused #then it stays", async () => {
    const { manager, clients, custom, start, finish } = await crowdedManager()
    const answer = deferred<string | undefined>()
    custom.answer = () => answer.promise

    const starting = settle(start("/b"))
    await start("/a")
    manager.releaseClient("/a", SERVER)
    answer.resolve(REFUSAL)

    expect((await starting).error).toBeInstanceOf(LspStartRefusedError)
    expect(clients.map((client) => client.stopCount)).toEqual([0])
    await finish()
  })

  it("#given too little memory even then #when a start is refused #then it is asked once more and stays refused", async () => {
    const { clients, room, asked, start, finish } = await crowdedManager()
    room.servers = 0

    expect((await settle(start("/b"))).error).toBeInstanceOf(LspStartRefusedError)
    expect(asked).toEqual(["/b", "/b"])
    expect(clients).toHaveLength(1)
    await finish()
  })

  it("#given an idle server that does not end #when the time to decide is over #then the start is refused and nothing starts late", async () => {
    const { clients, clock, asked, start, finish } = await crowdedManager({ holdStops: true })

    const starting = settle(start("/b"))
    await clients[0]?.ending.promise
    clock.advanceBy(START_DECISION_MS)

    expect(String((await starting).error)).toContain(REFUSAL)
    clients[0]?.stopped.open()
    expect(asked).toEqual(["/b"])
    expect(clients).toHaveLength(1)
    await finish()
  })

  it("#given a second memory check without an answer #when the time to decide is over #then it is ended and the start refused", async () => {
    const { clients, clock, custom, start, finish } = await crowdedManager()
    const secondAsked = deferred<AbortSignal | undefined>()
    // Like the real one, which allows a start when it is ended.
    custom.answer = async (nth, signal) => {
      if (nth === 1) return REFUSAL
      secondAsked.resolve(signal)
      return new Promise((resolve) => signal?.addEventListener("abort", () => resolve(undefined), { once: true }))
    }

    const starting = settle(start("/b"))
    const signal = await secondAsked.promise
    clock.advanceBy(START_DECISION_MS)

    expect((await starting).error).toBeInstanceOf(LspStartRefusedError)
    expect(signal?.aborted).toBe(true)
    expect(clients).toHaveLength(1)
    await finish()
  })

  // The signal goes out in the next phase of the event loop, so what happens in microtasks lies before it.
  const CHOSEN_BUT_NOT_KILLED = 50

  it("#given a server chosen to end #when the time to decide is over before the signal #then it is kept and stays usable", async () => {
    const { clients, clock, log, start, roots, finish } = await crowdedManager()
    const resident = clients[0]

    const starting = settle(start("/b"))
    await afterMicrotasks(CHOSEN_BUT_NOT_KILLED, () => clock.advanceBy(START_DECISION_MS))

    expect((await starting).error).toBeInstanceOf(LspStartRefusedError)
    await new Promise((resolve) => setImmediate(resolve))
    expect(resident?.endAtOnceCount).toBe(0)
    expect(log).toHaveLength(1)
    expect(log[0]).toMatch(/^kept the idle server typescript of \/a .*no time left$/)
    expect(roots()).toEqual(["/a"])
    expect(await start("/a")).toBe(resident as LspClient)
    await finish()
  })

  it("#given a server chosen to end #when it is asked for before the signal #then it is kept for that caller", async () => {
    const { clients, log, start, finish } = await crowdedManager()

    const starting = settle(start("/b"))
    let again: Promise<LspClient> | undefined
    await afterMicrotasks(CHOSEN_BUT_NOT_KILLED, () => (again = start("/a")))

    expect((await starting).error).toBeInstanceOf(LspStartRefusedError)
    expect(await again).toBe(clients[0] as LspClient)
    expect(clients[0]?.endAtOnceCount).toBe(0)
    expect(log[0]).toContain("in use again")
    await finish()
  })

  it("#given a server of the same worktree that is still stopping #when the time to decide is over #then the start is refused", async () => {
    const { manager, clients, clock, start, finish } = await crowdedManager({ holdStops: true })
    manager.invalidateClient("/a", SERVER)

    const starting = settle(start("/a"))
    await clock.waitForTimer(START_DECISION_MS)
    clock.advanceBy(START_DECISION_MS)

    expect((await starting).error).toBeInstanceOf(LspStartRefusedError)
    expect(clients).toHaveLength(1)
    await finish()
  })

  it("#given a refusal that comes after the time to decide #when it arrives #then nothing is ended for it", async () => {
    const { clients, clock, custom, start, finish } = await crowdedManager()
    const late = deferred<string | undefined>()
    custom.answer = () => late.promise

    const starting = settle(start("/b"))
    clock.advanceBy(START_DECISION_MS)
    late.resolve(REFUSAL)

    expect((await starting).error).toBeInstanceOf(LspStartRefusedError)
    expect(clients.map((client) => client.stopCount)).toEqual([0])
    await finish()
  })

  it.each([
    ["refuses", REFUSAL],
    ["allows it", undefined],
  ])(
    "#given timers that fire too late #when the memory check %s after the time to decide #then nothing is ended or started",
    async (_name, reason) => {
      const setNever = () => {
        const handle = setTimeout(() => {}, 0)
        clearTimeout(handle)
        return handle
      }
      const { clients, clock, custom, start, finish } = await crowdedManager({ setTimeout: setNever })
      custom.answer = async () => {
        clock.advanceBy(START_DECISION_MS)
        return reason
      }

      expect((await settle(start("/b"))).error).toBeInstanceOf(LspStartRefusedError)
      expect(clients.map((client) => client.stopCount)).toEqual([0])
      await finish()
    },
  )

  it("#given a size read on the manager's regular round #when the server is ended #then the log names it, the worktree and for whom", async () => {
    const read = deferred<void>()
    const memoryOf = async (groups: readonly number[]) => {
      queueMicrotask(read.resolve)
      return new Map(groups.map((group) => [group, 2900]))
    }
    const { log, start, finish } = await crowdedManager({ memoryOf })
    await read.promise

    await start("/b")

    expect(log).toHaveLength(1)
    for (const part of ["sent SIGKILL to ", "typescript of /a ", "pid 1,", "2900 MB", "for typescript of /b"])
      expect(log[0]).toContain(part)
    await finish()
  })
})

describe("LspManager when several starts need memory at once", () => {
  it("#given two calls for one server #when the first has to make room #then the second asks nothing and gets that server", async () => {
    const { clients, asked, start, finish } = await crowdedManager()

    const [first, second] = await Promise.all([start("/b"), start("/b")])

    expect(second).toBe(first)
    expect(clients).toHaveLength(2)
    expect(asked).toEqual(["/b", "/b"])
    await finish()
  })

  it("#given two worktrees that ask together #when the first makes room #then the second is asked about only once that server is starting", async () => {
    const holdStart = (index: number) => index === 1
    const { clients, asked, custom, start, roots, finish } = await crowdedManager({ holdStops: true, holdStart })
    const secondAsked = deferred<readonly string[]>()
    custom.answer = async (nth) => {
      if (nth === 3) secondAsked.resolve(roots())
      return nth === 2 ? undefined : REFUSAL
    }

    const first = start("/b")
    const second = settle(start("/c"))
    clients[0]?.stopped.open()

    // The first server is still being initialized here, so the second start does not wait for that.
    expect(await secondAsked.promise).toEqual(["/b"])
    expect((await second).error).toBeInstanceOf(LspStartRefusedError)
    expect(asked).toEqual(["/b", "/b", "/c"])
    clients[1]?.started.open()
    await first
    await finish()
  })

  it("#given a first question that is still open #when another worktree asks #then its question waits, so the first answer cannot count the same memory", async () => {
    const { asked, custom, start, finish } = await crowdedManager()
    const answer = deferred<string | undefined>()
    custom.answer = (nth) => (nth === 1 ? answer.promise : Promise.resolve(REFUSAL))

    const first = start("/b")
    const second = settle(start("/c"))
    await start("/a")
    expect(asked).toEqual(["/b"])
    answer.resolve(undefined)

    await first
    expect((await second).error).toBeInstanceOf(LspStartRefusedError)
    expect(asked).toEqual(["/b", "/c"])
    await finish()
  })

  it("#given a caller that leaves while it makes room #when another one needs a server #then that one does not wait for it", async () => {
    const { clients, start, roots, finish } = await crowdedManager({ holdStops: true })
    const caller = new AbortController()

    const first = settle(start("/b", caller.signal))
    await clients[0]?.ending.promise
    const second = start("/c")
    caller.abort()
    expect(String((await first).error)).toContain("Abort")
    clients[0]?.die("crash")

    await second
    expect(roots()).toEqual(["/c"])
    await finish()
  })
})
