/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { MonitorManager } from "./manager"
import { SHELL_JOB_DIR_ENV } from "./monitor-job"
import type { spawnMonitoredProcess } from "./process"
import type { MonitorRecord, OutputBatch } from "./types"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

type SpawnOptions = Parameters<typeof spawnMonitoredProcess>[0]

/** A machine whose collector looks after monitors, with one opencode process after the other on it. */
function machine(options: { swept?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "monitor-job-test-"))
  roots.push(root)
  const jobsRoot = join(root, "monitor-jobs")
  if (options.swept !== false) writeFileSync(`${jobsRoot}.swept`, "")
  const dir = join(jobsRoot, "mon_1")
  const job = () => JSON.parse(readFileSync(join(dir, "job.json"), "utf8"))
  let now = 1_000

  const opencode = () => {
    const spawned: SpawnOptions[] = []
    const kills: unknown[] = []
    const told: { batch: OutputBatch; record: MonitorRecord }[] = []
    let waiting: { count: number; resolve(): void } | undefined
    let accepts = true
    let output!: ReadableStreamDefaultController<Uint8Array>
    const exit = Promise.withResolvers<{ code: number | null; signal: string | null }>()
    const manager = new MonitorManager({
      pluginContext: unsafeTestValue({ client: {}, directory: "/repo" }),
      config: { batch_max_lines: 1, max_runtime_ms: 60_000 },
      deps: {
        randomId: () => "mon_1",
        outputRoot: root,
        jobsRoot,
        scheduler: { setTimer: () => 1, clearTimer: () => {}, now: () => now },
        registerManagerForCleanup: () => {},
        unregisterManagerForCleanup: () => {},
        log: () => {},
        spawnMonitoredProcess(input) {
          spawned.push(input)
          return {
            kill: () => kills.push(existsSync(dir) ? job().state : "no record"),
            exited: exit.promise,
            reaped: exit.promise.then(() => {}),
            stdout: new ReadableStream({ start(controller) { output = controller } }),
            stderr: new ReadableStream({ start: (controller) => controller.close() }),
          }
        },
        createInjector: (_record, _scheduleFlush, onDelivered) => ({
          queueBatch(record, batch) {
            told.push({ batch, record: { ...record } })
            if (accepts) onDelivered(record, batch)
            if (waiting && told.length >= waiting.count) waiting.resolve()
          },
          flushMonitor: async () => {},
          cancelMonitor: () => {},
          whenDrained: async () => {},
        }),
      },
    })
    return {
      manager, spawned, kills, told,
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
      end: (code = 0) => { output.close(); exit.resolve({ code, signal: null }) },
      lines: () => told.flatMap(({ batch }) => batch.lines.map(({ text }) => text)),
    }
  }
  const write = (name: string, value: object) => writeFileSync(join(dir, name), JSON.stringify({ version: 3, ...value }))
  return {
    dir, job, opencode,
    pass: (ms: number) => { now += ms },
    /** What the shell writes right before the command starts. */
    shellTookIt: () => write("handle.json", { attach: ["shell", "--attach", dir], stop: ["shell", "--stop", dir] }),
    result: (result: object) => write("result.json", { kind: "exit", ...result }),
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
    first.print("line 1\nother\n[vibeterm] a line of the shell's own\nline 2\n")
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
