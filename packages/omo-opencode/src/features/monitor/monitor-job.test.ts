/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { MonitorManager } from "./manager"
import { MonitorJob, SHELL_JOB_DIR_ENV } from "./monitor-job"
import { currentVibetermOwner } from "./monitor-job-owner"
import type { spawnMonitoredProcess } from "./process"
import type { MonitorRecord, OutputBatch } from "./types"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) {
    // A test that failed can leave it as nobody may write to.
    const dir = join(root, "monitor-jobs", "mon_1")
    if (existsSync(dir)) chmodSync(dir, 0o700)
    rmSync(root, { recursive: true, force: true })
  }
})

/** A record that is only the collector's any more. */
const FINISHED = { state: "stopping", stopReason: "cancelled", owner: null }

type SpawnOptions = Parameters<typeof spawnMonitoredProcess>[0]

/** A machine whose collector looks after monitors, with one opencode process after the other on it. */
function machine(options: { swept?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "monitor-job-test-"))
  roots.push(root)
  const jobsRoot = join(root, "monitor-jobs")
  if (options.swept !== false) writeFileSync(`${jobsRoot}.swept`, "")
  const dir = join(jobsRoot, "mon_1")
  const job = () => JSON.parse(readFileSync(join(dir, "job.json"), "utf8"))
  const recorded = () => {
    if (!existsSync(dir)) return "no record"
    try {
      return job().state
    } catch (error) {
      return String(error)
    }
  }
  let now = 1_000

  const opencode = (fails: { spawn?: () => void; injector?: () => void } = {}) => {
    const spawned: SpawnOptions[] = []
    const timers: { fn(): void; ms: number }[] = []
    const kills: unknown[] = []
    const told: { batch: OutputBatch; record: MonitorRecord }[] = []
    let waiting: { count: number; resolve(): void } | undefined
    let accepts = true
    let output!: ReadableStreamDefaultController<Uint8Array>
    let handedOver = Promise.resolve()
    let exit = Promise.withResolvers<{ code: number | null; signal: string | null }>()
    let reaped = Promise.withResolvers<void>()
    const manager = new MonitorManager({
      pluginContext: unsafeTestValue({ client: {}, directory: "/repo" }),
      config: { batch_max_lines: 1, max_runtime_ms: 60_000 },
      deps: {
        randomId: () => "mon_1",
        outputRoot: root,
        jobsRoot,
        scheduler: {
          setTimer: (fn, ms) => timers.push({ fn, ms }),
          clearTimer: (handle) => { delete timers[Number(handle) - 1] },
          now: () => now,
        },
        registerManagerForCleanup: () => {},
        unregisterManagerForCleanup: () => {},
        log: () => {},
        spawnMonitoredProcess(input) {
          fails.spawn?.()
          spawned.push(input)
          exit = Promise.withResolvers()
          reaped = Promise.withResolvers()
          return {
            kill: () => kills.push(recorded()),
            exited: exit.promise,
            reaped: reaped.promise,
            stdout: new ReadableStream({ start(controller) { output = controller } }),
            stderr: new ReadableStream({ start: (controller) => controller.close() }),
          }
        },
        createInjector: (_record, _scheduleFlush, onDelivered) => (fails.injector?.(), {
          queueBatch(record, batch) {
            told.push({ batch, record: { ...record } })
            if (accepts) onDelivered(record, batch)
            if (waiting && told.length >= waiting.count) waiting.resolve()
          },
          flushMonitor: async () => {},
          cancelMonitor: () => {},
          whenDrained: () => handedOver,
        }),
      },
    })
    let adopted = Promise.resolve()
    const adopt = manager.adoptSession.bind(manager)
    manager.adoptSession = (...args) => (adopted = adopt(...args))
    return {
      manager, spawned, kills, told,
      /** How long each timer that still runs was set for. */
      waits: () => timers.flatMap(({ ms }) => ms),
      /** Runs the next timer set for this long, up to the end of the look for monitors it starts. */
      async wait(ms: number) {
        const at = timers.findIndex((timer) => timer?.ms === ms)
        const { fn } = timers[at]!
        delete timers[at]
        now += ms
        fn()
        await adopted
      },
      /** A batch is on its way to the session until the returned function runs. */
      handingOver: () => {
        const { promise, resolve } = Promise.withResolvers<void>()
        handedOver = promise
        return resolve
      },
      start: (matchPattern?: string) => manager.start({ command: "tail -f log", label: "log", parentSessionId: "ses_1", ...(matchPattern ? { matchPattern } : {}) }),
      print: (text: string) => output.enqueue(new TextEncoder().encode(text)),
      /** Resolves once this many batches came; the end of the watch is one. */
      batches: (count: number) => {
        const { promise, resolve } = Promise.withResolvers<void>()
        waiting = { count, resolve }
        if (told.length >= count) resolve()
        return promise
      },
      refuse: () => { accepts = false },
      end: (code = 0) => { output.close(); exit.resolve({ code, signal: null }); reaped.resolve() },
      /** Its shell is gone, after a stop that ended the watch before. */
      shellGone: () => { reaped.resolve() },
      /** Its time limit ends the watch; its shell takes a moment longer. */
      expire: () => { spawned[0]!.onExpired!(); exit.resolve({ code: null, signal: "SIGALRM" }) },
      lines: () => told.flatMap(({ batch }) => batch.lines.map(({ text }) => text)),
    }
  }
  const write = (name: string, value: object) => writeFileSync(join(dir, name), JSON.stringify({ version: 3, ...value }))
  return {
    dir, job, opencode,
    now: () => now,
    pass: (ms: number) => { now += ms },
    /** What the shell writes right before the command starts. */
    shellTookIt: () => write("handle.json", { attach: ["shell", "--attach", dir], stop: ["shell", "--stop", dir] }),
    /** Where the shell put words of its own into what it hands on. */
    remarks: (...places: { from: number; to: number }[]) => write("remarks.json", { places }),
    result: (result: object) => write("result.json", { kind: "exit", ...result }),
    /** The record can't be changed, as on a full disk, until the returned function runs. */
    unwritable: () => {
      chmodSync(dir, 0o500)
      return () => chmodSync(dir, 0o700)
    },
    /** What Vibeterm writes when it puts the idle tab away and ends the monitor for that. */
    letGo: () => write("let-go.json", { at: 1 }),
    /** What Vibeterm writes once a session move told the end. */
    toldByMove: () => write("notice.json", { outcome: "handed-over", at: 1 }),
    change: (change: object) => writeFileSync(join(dir, "job.json"), JSON.stringify({ ...job(), ...change })),
  }
}

describe("a monitor's record", () => {
  test("#given a monitor whose command goes on #when its opencode ends #then the next one announces what was not, with new numbers, until the first time limit", async () => {
    // given
    const it = machine()
    const first = it.opencode()
    await first.start("line")
    expect(first.spawned[0]?.env?.[SHELL_JOB_DIR_ENV]).toBe(it.dir)
    it.shellTookIt()
    const before = "line 1\nother\n", remark = "[vibeterm] a line of the shell's own\n"
    it.remarks({ from: before.length, to: before.length + remark.length })
    first.print(`${before}${remark}line 2\n`)
    await first.batches(2)
    first.refuse()
    first.print("line 3\nlin")
    await first.batches(3)
    expect(first.manager.listRunning()).toMatchObject([{ id: "mon_1", survivesRestart: true }])

    // when
    await first.manager.shutdown()
    it.pass(20_000)
    const next = it.opencode()
    await next.manager.adoptSession("ses_1")

    // then
    expect(first.kills).toEqual(["background"])
    const announced = "line 1\nother\n[vibeterm] a line of the shell's own\nline 2\n".length
    expect(next.spawned).toMatchObject([{ attach: ["shell", "--attach", it.dir, "--skip", String(announced)], maxRuntimeMs: 40_000 }])
    next.print("line 3\nline 4\n")
    await next.batches(2)
    expect(next.lines()).toEqual(["line 3", "line 4"])
    expect(next.told.map(({ batch }) => batch.batchSeq)).toEqual([4, 5])
    it.result({ exitCode: 0 })
    next.end()
    await next.batches(3)
    expect(next.told.at(-1)).toMatchObject({ batch: { stillRunning: false }, record: { eventsDelivered: 4, exitCode: 0 } })
    await new Promise(setImmediate)
    expect(existsSync(it.dir)).toBe(false)
  })

  test("#given a command that prints lines like the shell's own #when nothing says that they are #then they are announced, and of a line the shell went on with only the command's part counts", async () => {
    // given
    const it = machine()
    const only = it.opencode()
    await only.start("vibeterm|Name")
    it.shellTookIt()

    // when
    const own = "[vibeterm] printed by the command\n", prompt = "Name: "
    it.remarks({ from: own.length + prompt.length, to: own.length + prompt.length + "[vibeterm] waits\n".length })
    only.print(`${own}${prompt}[vibeterm] waits\n`)
    await only.batches(2)

    // then
    expect(only.lines()).toEqual(["[vibeterm] printed by the command", "Name: "])
  })

  test("#given a process that is still taking a monitor up #when another one looks much later #then it is left to it, and to the next one once that process is gone", async () => {
    // given
    const it = machine()
    await it.opencode().start()
    it.shellTookIt()
    it.change({ owner: { pid: process.pid, start: "an earlier process with this pid" } })
    const long = new Date(Date.now() - 3_600_000)
    const claim = join(it.dir, "claiming")
    const claimedBy = (owner: object) => { writeFileSync(claim, JSON.stringify({ ...owner, id: "somebody" })); utimesSync(claim, long, long) }
    claimedBy((await currentVibetermOwner())!)
    const next = it.opencode()

    // when
    for (let look = 0; look < 3; look++) await next.manager.adoptSession("ses_1")

    // then
    expect(next.spawned).toEqual([])
    claimedBy({ pid: process.pid, start: "an earlier process with this pid" })
    for (let look = 0; look < 2; look++) await next.manager.adoptSession("ses_1")
    expect(next.spawned).toHaveLength(1)
    expect(existsSync(claim)).toBe(false)
  })

  test("#given the end of a watch that the session did not take #when its opencode ends #then the next one announces it", async () => {
    // given
    const it = machine()
    const first = it.opencode()
    await first.start()
    it.shellTookIt()
    first.refuse()
    it.result({ exitCode: 3 })
    first.end(3)
    await first.batches(1)

    // when
    await first.manager.shutdown()
    const next = it.opencode()
    await next.manager.adoptSession("ses_1")
    next.end(3)
    await next.batches(1)

    // then
    expect(next.told).toMatchObject([{ record: { status: "exited", exitCode: 3 } }])
  })

  test("#given an opencode that was killed #when another process has the session #then that one takes the monitor up, and no third one does", async () => {
    // given
    const it = machine()
    await it.opencode().start()
    it.shellTookIt()
    const next = it.opencode()

    // when
    await next.manager.adoptSession("ses_1")
    expect(next.spawned).toEqual([])
    it.change({ owner: { pid: process.pid, start: "an earlier process with this pid" } })
    await next.manager.adoptSession("ses_other")
    expect(next.spawned).toEqual([])
    await Promise.all([next.manager.adoptSession("ses_1"), next.manager.adoptSession("ses_1")])
    const third = it.opencode()
    await third.manager.adoptSession("ses_1")

    // then
    expect(next.spawned).toHaveLength(1)
    expect(third.spawned).toEqual([])
  })

  test("#given a monitor that is stopped #when its shell is told #then the record says so already, and no later process takes it up", async () => {
    // given
    const it = machine()
    const first = it.opencode()
    await first.start()
    it.shellTookIt()

    // when
    await first.manager.stop("mon_1")
    await first.manager.shutdown()
    it.change({ owner: null })
    const next = it.opencode()
    await next.manager.adoptSession("ses_1")

    // then
    expect(first.kills).toEqual(["stopping"])
    expect(next.spawned).toEqual([])
    expect(it.job()).toMatchObject({ state: "stopping", stopReason: "cancelled", owner: null })
  })

  test.each([
    ["its shell wrote down the end", true],
    ["its shell was cut off before that", false],
  ])("#given a person who stops a monitor from the list #when %s #then its command is told to end, and it counts as ended: %p", async (_case, ended) => {
    // given
    const it = machine()
    const only = it.opencode()
    await only.start()
    it.shellTookIt()

    // when
    const stopped = only.manager.stopBackgroundItem("ses_1", "mon_1")
    if (ended) it.result({ stopReason: undefined })
    only.refuse()
    only.end(143)

    // then
    expect(only.kills).toEqual(["stopping"])
    expect(await stopped).toBe(ended)
    await only.batches(1)
    expect(only.told).toMatchObject([{ record: { status: "exited", stoppedByPerson: true } }])
  })

  test("#given a stop that cannot be written down #when the monitor's command ends later by itself #then its end does not count as cancelled", async () => {
    // given
    const it = machine()
    const only = it.opencode()
    await only.start()
    it.shellTookIt()

    // when
    const restore = it.unwritable()
    await expect(only.manager.stopBackgroundItem("ses_1", "mon_1")).rejects.toThrow()
    restore()
    it.result({ stopReason: undefined })
    only.end(0)
    await only.batches(1)

    // then
    expect(only.kills).toEqual([])
    expect(only.manager.listBackgroundItems("ses_1")).toMatchObject([{ id: "mon_1", status: "completed" }])
  })

  test("#given a person's stop whose opencode ends before the session heard of it #when the next one takes the monitor up #then it announces the end", async () => {
    // given
    const it = machine()
    const first = it.opencode()
    await first.start()
    it.shellTookIt()
    void first.manager.stopBackgroundItem("ses_1", "mon_1")

    // when
    await first.manager.shutdown()
    const next = it.opencode()
    await next.manager.adoptSession("ses_1")
    it.result({ exitCode: 143 })
    next.end(143)
    await next.batches(1)

    // then
    expect(next.told).toMatchObject([{ record: { status: "exited", stoppedByPerson: true } }])
  })

  test("#given a monitor a person switched to queued #when the next opencode takes it up #then it still is, and a stop does not change what they chose", async () => {
    // given
    const it = machine()
    const first = it.opencode()
    await first.start()
    it.shellTookIt()
    first.manager.setWake("ses_1", "mon_1", "queue")
    expect(it.job()).toMatchObject({ wake: "queue" })

    // when
    await first.manager.shutdown()
    const next = it.opencode()
    await next.manager.adoptSession("ses_1")

    // then
    expect(next.manager.listBackgroundItems("ses_1")).toMatchObject([{ id: "mon_1", status: "running", wake: "queue" }])
    next.manager.setWake("ses_1", "mon_1", "turn")
    expect(next.manager.setWake("ses_1", "mon_1", "queue", true)).toEqual({ wake: "turn", late: false })
    expect(it.job()).toMatchObject({ wake: "turn" })
  })

  test.each([
    ["its time ran out meanwhile", { stopReason: "timeout" }, { status: "exited", signal: "SIGALRM" }],
    ["the machine started again", { kind: "lost" }, { status: "failed" }],
  ] as const)("#given a monitor nobody followed #when %s #then the session is told that", async (_case, result, record) => {
    // given
    const it = machine()
    const first = it.opencode()
    await first.start()
    it.shellTookIt()
    await first.manager.shutdown()
    it.result(result)

    // when
    const next = it.opencode()
    await next.manager.adoptSession("ses_1")
    next.end(130)
    await next.batches(1)

    // then
    expect(next.told).toMatchObject([{ record }])
  })

  test("#given a deleted session #when nobody follows its monitor #then the record tells the collector to stop it", async () => {
    // given
    const it = machine()
    const first = it.opencode()
    await first.start()
    it.shellTookIt()
    await first.manager.shutdown()

    // when
    await it.opencode().manager.stopSessionMonitors("ses_1")

    // then
    expect(it.job()).toMatchObject({ state: "stopping", stopReason: "cancelled" })
  })

  test.each([
    ["ended meanwhile", true, Number.POSITIVE_INFINITY],
    ["is not known to have ended", false, 30_000],
  ])("#given a monitor that %s #when it is taken up after its time limit #then reading what is left does not count as running too long", async (_case, ended, maxRuntimeMs) => {
    // given
    const it = machine()
    const first = it.opencode()
    await first.start()
    it.shellTookIt()
    await first.manager.shutdown()
    if (ended) it.result({ exitCode: 0 })
    it.pass(3_600_000)

    // when
    const next = it.opencode()
    await next.manager.adoptSession("ses_1")

    // then
    expect(next.spawned).toMatchObject([{ maxRuntimeMs }])
  })

  test("#given a record that cannot be written #when lines come and a person switches the monitor #then no line is lost, and later ones follow", async () => {
    // given
    const it = machine()
    const only = it.opencode()
    await only.start()
    it.shellTookIt()

    // when
    const restore = it.unwritable()
    only.print("line 1\nline 2\n")
    await only.batches(2)
    expect(only.manager.setWake("ses_1", "mon_1", "queue")).toEqual({ wake: "queue", late: false })
    restore()
    only.print("line 3\n")
    await only.batches(3)

    // then
    expect(only.lines()).toEqual(["line 1", "line 2", "line 3"])
    expect(it.job()).toMatchObject({ lines: { sequence: 3, bytes: "line 1\nline 2\nline 3\n".length } })
  })

  test("#given a monitor that Vibeterm ended with its idle tab #when the session opens again #then its end waits for the next message", async () => {
    // given
    const it = machine()
    const first = it.opencode()
    await first.start()
    it.shellTookIt()
    await first.manager.shutdown()
    it.letGo()
    it.result({ exitCode: 143 })

    // when
    const next = it.opencode()
    await next.manager.adoptSession("ses_1")
    next.end(143)
    await next.batches(1)

    // then
    expect(next.told).toMatchObject([{ batch: { stillRunning: false }, record: { wake: "queue" } }])
  })

  test("#given a record that cannot be read #when a person stops the monitor #then the stop is on record all the same, before its process hears of it", async () => {
    // given
    const it = machine()
    const only = it.opencode()
    await only.start()
    it.shellTookIt()

    // when
    chmodSync(join(it.dir, "job.json"), 0o000)
    const stopped = only.manager.stopBackgroundItem("ses_1", "mon_1")
    only.shellGone()
    await stopped

    // then
    expect(only.kills).toEqual(["stopping"])
    expect(it.job()).toMatchObject({ state: "stopping", stopReason: "cancelled" })
  })

  test("#given a record that can be neither read nor written #when a person stops the monitor #then the stop fails, instead of leaving the command running as stopped", async () => {
    // given
    const it = machine()
    const only = it.opencode()
    await only.start()
    it.shellTookIt()
    const file = join(it.dir, "job.json")

    // when
    chmodSync(file, 0o000)
    const restore = it.unwritable()
    await expect(only.manager.stopBackgroundItem("ses_1", "mon_1")).rejects.toThrow()
    restore()
    chmodSync(file, 0o600)

    // then
    expect(only.kills).toEqual([])
    expect(only.manager.listBackgroundItems("ses_1")).toMatchObject([{ id: "mon_1", status: "running" }])
  })

  test("#given a session that is deleted #when the stop of its monitor fails #then the monitor is off the list, and the failure is reported", async () => {
    // given
    const it = machine()
    const only = it.opencode()
    await only.start()
    it.shellTookIt()

    // when
    const restore = it.unwritable()
    await expect(only.manager.stopSessionMonitors("ses_1")).rejects.toThrow()
    restore()

    // then
    expect(only.manager.list("ses_1")).toEqual([])
    expect(only.kills).toEqual([])
    await only.wait(60_000)
    expect(only.kills).toEqual(["stopping"])
    expect(only.waits()).toEqual([])
  })

  for (const whose of ["whose follower has died", "an earlier process left"] as const) {
    test(`#given a session that is deleted #when the stop of a monitor ${whose} fails #then it is tried again`, async () => {
      // given
      const it = machine()
      const first = it.opencode()
      await first.start()
      it.shellTookIt()
      let only = first
      if (whose === "whose follower has died") {
        first.end(1)
        await new Promise(setImmediate)
      } else {
        await first.manager.shutdown()
        only = it.opencode()
      }

      // when
      const restore = it.unwritable()
      await expect(only.manager.stopSessionMonitors("ses_1")).rejects.toThrow()
      expect(only.waits()).toEqual([60_000])
      await only.wait(60_000)
      await new Promise(setImmediate)
      expect(only.waits()).toEqual([60_000])
      restore()
      await only.wait(60_000)
      await new Promise(setImmediate)

      // then
      expect(it.job()).toMatchObject({ state: "stopping", stopReason: "cancelled" })
      expect(only.waits()).toEqual([])
    })
  }

  test("#given a session whose monitor could not be stopped when it was deleted #when its opencode ends #then the monitor is stopped with it", async () => {
    // given
    const it = machine()
    const only = it.opencode()
    await only.start()
    it.shellTookIt()
    const restore = it.unwritable()
    await expect(only.manager.stopSessionMonitors("ses_1")).rejects.toThrow()
    restore()

    // when
    await only.manager.shutdown()

    // then
    expect(it.job()).toMatchObject({ state: "stopping", stopReason: "cancelled" })
    expect(only.kills).toEqual(["stopping"])
  })

  test("#given a monitor whose follower is gone #when it is given up and that cannot be written down #then that is tried again, and nobody keeps it", async () => {
    // given
    const it = machine()
    const only = it.opencode()
    await only.start()
    it.shellTookIt()
    only.end(1)
    await new Promise(setImmediate)
    expect(it.job()).toMatchObject({ owner: null })
    const file = join(it.dir, "job.json")
    chmodSync(file, 0o000)
    const restore = it.unwritable()

    // when
    while (only.told.length === 0) {
      await only.wait(only.waits()[0]!)
      await new Promise(setImmediate)
    }
    expect(only.waits()).toEqual([60_000])
    restore()
    chmodSync(file, 0o600)
    await only.wait(60_000)

    // then
    expect(it.job()).toMatchObject(FINISHED)
    expect(only.waits()).toEqual([])
  })

  for (const last of ["a later try", "the end of its opencode"] as const) {
    test(`#given a session that knows the end of its monitor #when that could not be written down #then ${last} does it, and the next opencode has nothing to tell`, async () => {
      // given
      const it = machine()
      const only = it.opencode()
      await only.start()
      it.shellTookIt()
      it.result({ exitCode: 0 })
      const restore = it.unwritable()
      only.end()
      await only.batches(1)
      await new Promise(setImmediate)
      expect(it.job()).toMatchObject({ state: "background" })
      expect(only.waits()).toEqual([60_000])
      await only.wait(60_000)
      expect(only.waits()).toEqual([60_000])

      // when
      restore()
      if (last === "a later try") await only.wait(60_000)
      else await only.manager.shutdown()

      // then
      expect(only.waits()).toEqual([])
      const next = it.opencode()
      await next.manager.adoptSession("ses_1")
      expect([next.spawned, next.told, next.waits()]).toEqual([[], [], []])
    })
  }

  test("#given a monitor whose setup fails while its record cannot be written #when it starts #then its process is stopped all the same", async () => {
    // given
    const it = machine()
    let restore = () => {}
    const only = it.opencode({
      injector: () => {
        it.shellTookIt()
        restore = it.unwritable()
        throw new Error("no injector")
      },
    })

    // when
    await expect(only.start()).rejects.toThrow("no injector")
    restore()

    // then
    expect(only.kills).toHaveLength(1)
  })

  test("#given a full disk #when a monitor starts #then it runs without a record and ends with its opencode", async () => {
    // given
    const it = machine()
    mkdirSync(it.dir, { recursive: true })
    it.unwritable()
    const only = it.opencode()

    // when
    await only.start()

    // then
    expect(only.spawned[0]?.env).toBeUndefined()
    expect(existsSync(it.dir)).toBe(false)
  })

  test("#given a person's stop the session was told of #when the shell was killed before it wrote the end down #then the command is the collector's to stop, and no later process tells it again", async () => {
    // given
    const it = machine()
    const first = it.opencode()
    await first.start()
    it.shellTookIt()

    // when
    const stopped = first.manager.stopBackgroundItem("ses_1", "mon_1")
    first.end(137)
    expect(await stopped).toBe(false)
    await first.batches(1)
    await new Promise(setImmediate)

    // then
    expect(it.job()).toMatchObject({ state: "stopping", stopReason: "cancelled", owner: null })
    expect(it.job()).not.toHaveProperty("stoppedByPerson")
    const next = it.opencode()
    await next.manager.adoptSession("ses_1")
    expect(next.spawned).toEqual([])
  })

  test("#given a command that goes on #when what follows it dies #then the session hears of no end, and the monitor is followed again with nothing lost or told twice", async () => {
    // given
    const it = machine()
    const only = it.opencode()
    await only.start()
    it.shellTookIt()
    only.print("line 1\n")
    await only.batches(1)

    // when
    only.end(1)
    await new Promise(setImmediate)

    // then
    expect(only.manager.list("ses_1")).toMatchObject([{ id: "mon_1", status: "running" }])
    expect(it.job()).toMatchObject({ state: "background", owner: null })
    await only.wait(5_000)
    expect(only.spawned[1]).toMatchObject({ attach: ["shell", "--attach", it.dir, "--skip", String("line 1\n".length)] })
    only.print("line 2\n")
    await only.batches(2)
    it.result({ exitCode: 0 })
    only.end(0)
    await only.batches(3)
    expect(only.lines()).toEqual(["line 1", "line 2"])
    expect(only.told.map(({ batch }) => batch.stillRunning)).toEqual([true, true, false])
    expect(only.told.at(-1)).toMatchObject({ record: { status: "exited", exitCode: 0 } })
  })

  test("#given a command nobody follows at the moment #when the agent stops it, or its opencode ends #then the command is stopped, or left to the next one", async () => {
    for (const [end, record] of [
      [(manager: MonitorManager) => manager.stop("mon_1"), { state: "stopping", stopReason: "cancelled", owner: null }],
      [(manager: MonitorManager) => manager.shutdown(), { state: "background", owner: null }],
    ] as const) {
      // given
      const it = machine()
      const only = it.opencode()
      await only.start()
      it.shellTookIt()
      only.end(1)
      await new Promise(setImmediate)

      // when
      await end(only.manager)
      await new Promise(setImmediate)

      // then
      expect(it.job()).toMatchObject(record)
      expect(only.told).toEqual([])
    }
  })

  test.each([
    ["cannot be started", true, {}, { status: "failed" }, [30, 32]],
    ["starts and dies at once", false, {}, { status: "failed" }, [30, 32]],
    ["cannot be started, and the command has ended", true, { exitCode: 3 }, { status: "exited", exitCode: 3 }, [4, 6]],
    ["cannot be started, and the collector stopped the command at its time limit", true, { stopReason: "timeout" }, { status: "exited", signal: "SIGALRM" }, [4, 6]],
  ] as const)("#given a command whose follower %s #when that lasts #then the session is told what is known of its end, once, and soon when that is known", async (_case, throws, result, record, [atLeast, atMost]) => {
    // given
    const it = machine()
    const first = it.opencode()
    await first.start()
    it.shellTookIt()
    await first.manager.shutdown()
    if (Object.keys(result).length > 0) it.result(result)
    let tries = 0
    const next: ReturnType<typeof it.opencode> = it.opencode({ spawn: () => { tries++; if (throws) throw new Error("ENOENT") } })

    // when
    await next.manager.adoptSession("ses_1")
    const from = it.now()
    while (next.told.length === 0 && it.now() - from < 3_600_000) {
      if (!throws) next.end(1)
      await new Promise(setImmediate)
      const [ms] = next.waits()
      if (ms === undefined) break
      await next.wait(ms)
      await new Promise(setImmediate)
    }

    // then
    expect(next.told).toMatchObject([{ batch: { stillRunning: false }, record }])
    expect((it.now() - from) / 60_000).toBeWithin(atLeast, atMost)
    expect(tries).toBeGreaterThanOrEqual(8)
    expect(next.waits()).toEqual([])
    expect(existsSync(it.dir) ? it.job() : FINISHED).toMatchObject(FINISHED)
  })

  test("#given a follower that failed #when the session goes idle again and again #then the wait before the next try stays as it was", async () => {
    // given
    const it = machine()
    const first = it.opencode()
    await first.start()
    it.shellTookIt()
    await first.manager.shutdown()
    let tries = 0
    const next = it.opencode({ spawn: () => { tries++; throw new Error("ENOENT") } })
    await next.manager.adoptSession("ses_1")

    // when
    for (let turn = 0; turn < 8; turn++) {
      it.pass(10_000)
      await next.manager.adoptSession("ses_1")
    }

    // then
    expect(tries).toBe(1)
    expect(next.told).toEqual([])
    expect(next.waits()).toEqual([5_000])
  })

  test("#given a command nobody follows at the moment #when its record cannot be read for a while #then it is followed again after that", async () => {
    // given
    const it = machine()
    const only = it.opencode()
    await only.start()
    it.shellTookIt()
    only.end(1)
    await new Promise(setImmediate)
    const file = join(it.dir, "job.json")

    // when
    chmodSync(file, 0o000)
    await only.wait(5_000)
    expect(only.manager.list("ses_1")).toMatchObject([{ id: "mon_1", status: "running" }])
    chmodSync(file, 0o600)
    await only.wait(only.waits()[0]!)

    // then
    expect(only.spawned).toHaveLength(2)
  })

  test("#given a command nobody follows at the moment #when its record can never be read again #then the session is told that the monitor failed, under a number that is new to it", async () => {
    // given
    const it = machine()
    const only = it.opencode()
    await only.start()
    it.shellTookIt()
    only.print("line 1\nline 2\n")
    await only.batches(2)
    only.end(1)
    await new Promise(setImmediate)
    const from = it.now()

    // when
    chmodSync(join(it.dir, "job.json"), 0o000)
    while (only.told.length === 2 && it.now() - from < 3_600_000) {
      await only.wait(only.waits()[0]!)
      await new Promise(setImmediate)
    }

    // then
    expect(only.told.slice(2)).toMatchObject([{ batch: { stillRunning: false, batchSeq: 3 }, record: { status: "failed", label: "log" } }])
    expect((it.now() - from) / 60_000).toBeWithin(30, 32)
    expect(only.waits()).toEqual([])
    // What this process still knew of it is on record as told, so no later one tells it again or uses that number.
    expect(it.job()).toMatchObject({ ...FINISHED, lines: { sequence: 3 } })
  })

  test("#given eight failed tries #when the machine sleeps for an hour and a follower works after that #then the monitor goes on", async () => {
    // given
    const it = machine()
    const first = it.opencode()
    await first.start()
    it.shellTookIt()
    await first.manager.shutdown()
    let broken = true
    const next = it.opencode({ spawn: () => { if (broken) throw new Error("ENOENT") } })
    await next.manager.adoptSession("ses_1")
    for (let tries = 1; tries < 8; tries++) await next.wait(next.waits()[0]!)

    // when
    it.pass(3_600_000)
    broken = false
    await next.wait(next.waits()[0]!)

    // then
    expect(next.spawned).toHaveLength(1)
    expect(next.told).toEqual([])
    expect(next.waits()).toEqual([])
  })

  test("#given a monitor that is given up #when its record is removed before that is told #then nothing is created again", async () => {
    // given
    const it = machine()
    let givenUp = false
    const only = it.opencode({ injector: () => { if (givenUp) rmSync(it.dir, { recursive: true, force: true }) } })
    await only.start()
    it.shellTookIt()
    only.end(1)
    await new Promise(setImmediate)
    chmodSync(join(it.dir, "job.json"), 0o000)
    givenUp = true

    // when
    while (only.told.length === 0) {
      await only.wait(only.waits()[0]!)
      await new Promise(setImmediate)
    }

    // then
    expect(only.told).toMatchObject([{ record: { status: "failed" } }])
    expect(existsSync(it.dir)).toBe(false)
    expect(only.waits()).toEqual([])
  })

  test("#given a monitor whose record cannot be read #when telling its failure fails #then that is tried again", async () => {
    // given
    const it = machine()
    let broken = false
    const only = it.opencode({ injector: () => { if (broken) throw new Error("no injector") } })
    await only.start()
    it.shellTookIt()
    only.end(1)
    await new Promise(setImmediate)
    chmodSync(join(it.dir, "job.json"), 0o000)

    // when
    broken = true
    for (const from = it.now(); it.now() - from < 40 * 60_000;) {
      expect(only.waits()).toHaveLength(1)
      await only.wait(only.waits()[0]!)
    }
    expect(only.told).toEqual([])
    broken = false
    await only.wait(only.waits()[0]!)
    await only.batches(1)

    // then
    expect(only.told).toMatchObject([{ record: { status: "failed" } }])
  })

  test("#given a take-up that fails while it is set up #when the command goes on #then its output file stays", async () => {
    // given
    const it = machine()
    const first = it.opencode()
    const { outputFile } = await first.start()
    it.shellTookIt()
    await first.manager.shutdown()

    // when
    await it.opencode({ injector: () => { throw new Error("no injector") } }).manager.adoptSession("ses_1")

    // then
    expect(existsSync(outputFile!)).toBe(true)
  })

  test("#given a session that is deleted #when its monitor is being taken up at that moment #then nobody follows it, and the collector stops it", async () => {
    // given
    const it = machine()
    const first = it.opencode()
    await first.start()
    it.shellTookIt()
    await first.manager.shutdown()
    const next = it.opencode()

    // when
    const adopted = next.manager.adoptSession("ses_1")
    await next.manager.stopSessionMonitors("ses_1")
    await adopted

    // then
    expect(next.spawned).toEqual([])
    expect(it.job()).toMatchObject({ state: "stopping", stopReason: "cancelled", owner: null })
  })

  test("#given a monitor without a record #when it is stopped while no file can be opened #then its process is told all the same", async () => {
    // given
    const it = machine({ swept: false })
    const only = it.opencode()
    await only.start()
    mkdirSync(it.dir, { recursive: true })
    writeFileSync(join(it.dir, "job.json"), "")
    writeFileSync(join(it.dir, "handle.json"), "")
    for (const name of ["job.json", "handle.json"]) chmodSync(join(it.dir, name), 0o000)

    // when
    await only.manager.stop("mon_1")

    // then
    expect(only.kills).toHaveLength(1)
  })

  test("#given a line longer than what is read at once #when its end comes after it was announced #then the next process does not announce it again", async () => {
    // given
    const it = machine()
    const only = it.opencode()
    await only.start()
    it.shellTookIt()
    const line = `${"x".repeat(20_000)}\n`

    // when
    only.print(line.slice(0, 15_000))
    await only.batches(1)
    expect(it.job().lines.bytes).toBe(0)
    only.print(line.slice(15_000))
    only.print(line.slice(0, 15_000))
    await only.batches(2)

    // then
    expect(only.lines().map((text) => text.length)).toEqual([8_192, 8_192])
    expect(it.job().lines.bytes).toBe(line.length)
  })

  test("#given a monitor whose time ran out #when its opencode ends before the shell is through #then no later process tells of it again", async () => {
    // given
    const it = machine()
    const first = it.opencode()
    await first.start()
    it.shellTookIt()
    first.expire()
    await first.batches(1)
    expect(first.told).toMatchObject([{ record: { signal: "SIGALRM" } }])

    // when
    await first.manager.shutdown()
    it.change({ owner: null })
    const next = it.opencode()
    await next.manager.adoptSession("ses_1")

    // then
    expect(next.spawned).toEqual([])
  })

  test("#given a stop by the agent #when the shell is killed before it is through #then the collector may finish it while this opencode lives", async () => {
    // given
    const it = machine()
    const only = it.opencode()
    await only.start()
    it.shellTookIt()

    // when
    await only.manager.stop("mon_1")
    only.shellGone()
    await new Promise(setImmediate)

    // then
    expect(it.job()).toMatchObject({ state: "stopping", stopReason: "cancelled", owner: null })
  })

  test("#given an opencode that takes long to end #when the next one has the session #then that one tries again until it has the monitor, though nothing happens in the session", async () => {
    // given
    const it = machine()
    await it.opencode().start()
    it.shellTookIt()
    const next = it.opencode()
    await next.manager.adoptSession("ses_1")

    // when
    await next.wait(5_000)
    expect(next.spawned).toEqual([])
    it.change({ owner: { pid: process.pid, start: "an earlier process with this pid" } })
    await next.wait(10_000)

    // then
    expect(next.spawned).toHaveLength(1)
    expect(next.waits()).toEqual([])
  })

  test("#given a surviving command that cannot be followed at once #when the next opencode tries #then the command goes on, and a later try takes it up", async () => {
    // given
    const it = machine()
    const first = it.opencode()
    await first.start()
    it.shellTookIt()
    await first.manager.shutdown()
    let broken = true
    const next = it.opencode({ spawn: () => { if (broken) throw new Error("ENOENT") } })

    // when
    await next.manager.adoptSession("ses_1")
    expect(it.job()).toMatchObject({ state: "background", owner: null })
    broken = false
    await next.wait(5_000)

    // then
    expect(next.spawned).toHaveLength(1)
  })

  test("#given a batch on its way to the session #when its opencode ends #then the monitor is let go once the session has it", async () => {
    // given
    const it = machine()
    const first = it.opencode()
    await first.start()
    it.shellTookIt()
    const arrived = first.handingOver()

    // when
    const ended = first.manager.shutdown()
    await new Promise(setImmediate)
    expect(it.job().owner).not.toBeNull()
    arrived()
    await ended

    // then
    expect(it.job().owner).toBeNull()
  })

  test("#given a process that takes a monitor up #when the last one writes at that moment #then what it wrote stays", async () => {
    // given
    const it = machine()
    await it.opencode().start()
    it.shellTookIt()
    const { start } = (await currentVibetermOwner())!
    it.change({ owner: { pid: process.pid, start: `${start.slice(0, start.lastIndexOf(":"))}:1` } })

    // when
    const claim = new MonitorJob("mon_1", dirname(it.dir), true).claim()
    // Its turn begins within a few steps, and then it asks the system about the last owner, which takes longer.
    for (let step = 0; step < 100 && !existsSync(join(it.dir, "claiming")); step++) await Promise.resolve()
    expect(existsSync(join(it.dir, "claiming"))).toBe(true)
    it.change({ lines: { sequence: 7, bytes: 70 } })

    // then
    expect(await claim).toMatchObject({ lines: { sequence: 7, bytes: 70 } })
    expect(it.job()).toMatchObject({ lines: { sequence: 7, bytes: 70 }, owner: { start } })
  })

  test("#given a monitor whose end a session move told #when the session comes back #then it is not told again", async () => {
    // given
    const it = machine()
    const first = it.opencode()
    await first.start()
    it.shellTookIt()
    await first.manager.shutdown()
    it.result({ exitCode: 0 })
    it.toldByMove()

    // when
    const next = it.opencode()
    await next.manager.adoptSession("ses_1")

    // then
    expect(next.spawned).toEqual([])
    expect(next.waits()).toEqual([])
  })

  test("#given no collector that looks after monitors #when one starts #then it ends with its opencode, as ever", async () => {
    // given
    const it = machine({ swept: false })
    const only = it.opencode()

    // when
    await only.start()

    // then
    expect(only.spawned[0]?.env).toBeUndefined()
    expect(existsSync(it.dir)).toBe(false)
    expect(only.manager.listRunning()[0]?.survivesRestart).toBeUndefined()
    await only.manager.shutdown()
    expect(only.kills).toEqual(["no record"])
  })
})
