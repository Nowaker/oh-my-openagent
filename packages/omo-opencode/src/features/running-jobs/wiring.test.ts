import { noticeField } from "@oh-my-opencode/utils/background-notice"
import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRunningJobsLedger } from "./wiring"
import { RunningJobsLedger } from "./ledger"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("createRunningJobsLedger", () => {
  test("#given a running task, monitor and bash command #when flushed #then each is recorded under its session, and a later process reports all three with one notice each", async () => {
    // given
    const root = mkdtempSync(join(tmpdir(), "omo-running-jobs-wiring-"))
    roots.push(root)
    const startedAt = new Date("2026-11-10T00:00:00.000Z")
    const ledger = createRunningJobsLedger({
      root,
      backgroundManager: {
        listUnfinishedTasks: () => [
          {
            id: "bg_1",
            parentSessionId: "ses_p",
            description: "review",
            agent: "Sisyphus-Junior",
            sessionId: "ses_c",
            startedAt,
            prompt: "p",
            status: "running",
          },
        ],
        queueSessionNotice: async () => {},
      },
      monitorManager: {
        listRunning: () => [
          {
            id: "mon_1",
            parentSessionId: "ses_p",
            label: "ticks",
            command: "for i in 1 2; do echo $i; done",
            startedAt,
            timeoutMs: 60_000,
            outputFile: "/tmp/m",
          },
        ],
      },
      bashBackgroundManager: {
        listAll: () => [
          {
            id: "bash_1",
            sessionID: "ses_p",
            command: "make",
            outputPath: "/tmp/b",
            startedAt: startedAt.getTime(),
            timeoutMs: null,
          },
          // Recorded, so that nothing ends the process with it, but its host reports it when it is lost.
          {
            id: "job_1",
            sessionID: "ses_p",
            command: "https://example.com",
            tool: "webfetch",
            outputPath: "",
            startedAt: startedAt.getTime(),
            timeoutMs: 60_000,
          },
        ],
      },
      argv: [],
    })

    // when
    ledger.flush()

    // then
    const jobs = JSON.parse(readFileSync(join(root, "ses_p.json"), "utf8")).jobs
    expect(jobs.map((job: { kind: string; id: string }) => [job.kind, job.id])).toEqual([
      ["task", "bg_1"],
      ["monitor", "mon_1"],
      ["bash", "bash_1"],
      ["bash", "job_1"],
    ])

    // when
    const notices: Array<[string, string]> = []
    const next = createRunningJobsLedger({
      root,
      backgroundManager: {
        listUnfinishedTasks: () => [],
        queueSessionNotice: async (s, n) => {
          notices.push([s, n])
        },
      },
      bashBackgroundManager: { listAll: () => [] },
      argv: [],
      isAlive: () => false,
      pid: process.pid + 1,
    })
    next.claimSession("ses_p")
    await Promise.resolve()

    // then
    expect(next).toBeInstanceOf(RunningJobsLedger)
    expect(notices.map(([session, notice]) => [session, noticeField(notice, "call"), noticeField(notice, "status")?.split(" ")[0]])).toEqual([
      ["ses_p", "background_task", "lost"],
      ["ses_p", "vibeterm_monitor_event", "lost"],
      ["ses_p", "vibeterm_bash_exit", "lost"],
    ])
  })

  test("#given a command that survives a restart beside one that does not #when a later process claims the session #then only the other is reported lost", async () => {
    // given
    const root = mkdtempSync(join(tmpdir(), "omo-running-jobs-wiring-"))
    roots.push(root)
    const notices: string[] = []
    const backgroundManager = {
      listUnfinishedTasks: () => [],
      queueSessionNotice: async (_session: string, notice: string) => {
        notices.push(notice)
      },
    }
    const command = { sessionID: "ses_p", command: "make", outputPath: "/tmp/b", startedAt: 0, timeoutMs: null }
    createRunningJobsLedger({
      root,
      backgroundManager,
      bashBackgroundManager: { listAll: () => [{ ...command, id: "bash_kept", survivesRestart: true }, { ...command, id: "bash_ends" }] },
      argv: [],
    }).flush()
    const jobs: { survivesRestart?: boolean }[] = JSON.parse(readFileSync(join(root, "ses_p.json"), "utf8")).jobs
    expect(jobs.map((job) => job.survivesRestart)).toEqual([true, undefined])

    // when
    const next = createRunningJobsLedger({
      root, backgroundManager, bashBackgroundManager: { listAll: () => [] }, argv: [], isAlive: () => false, pid: process.pid + 1,
    })
    await next.claimSession("ses_p")

    // then
    expect(notices.map((notice) => noticeField(notice, "id"))).toEqual(["bash_ends"])
  })

  test("#given an opencode killed right after commands started #when a later process claims the session #then one that still runs, or that this process heard of, is not reported lost", async () => {
    // given
    const root = mkdtempSync(join(tmpdir(), "omo-running-jobs-wiring-"))
    roots.push(root)
    const shellJobsRoot = join(root, "shell-jobs")
    const handle = (id: string, ready: boolean, version = 2) => {
      mkdirSync(join(shellJobsRoot, id), { recursive: true })
      writeFileSync(join(shellJobsRoot, id, "handle.json"), JSON.stringify({ version, ready }))
    }
    handle("bash_runs", true)
    handle("bash_starting", false)
    handle("bash_unknown_format", true, 1)
    const notices: string[] = []
    const backgroundManager = {
      listUnfinishedTasks: () => [],
      queueSessionNotice: async (_session: string, notice: string) => {
        notices.push(notice)
      },
    }
    const command = { sessionID: "ses_p", command: "make", outputPath: "/tmp/b", startedAt: 0, timeoutMs: null }
    const ids = ["bash_runs", "bash_starting", "bash_unknown_format", "bash_no_record", "bash_ended_here"]
    createRunningJobsLedger({
      root, backgroundManager, bashBackgroundManager: { listAll: () => ids.map((id) => ({ ...command, id })) }, argv: [],
    }).flush()

    // when
    const next = createRunningJobsLedger({
      root, shellJobsRoot, backgroundManager, argv: [], isAlive: () => false, pid: process.pid + 1,
      bashBackgroundManager: { listAll: () => [], heardOf: (id) => id === "bash_ended_here" },
    })
    await next.claimSession("ses_p")

    // then
    expect(notices.map((notice) => noticeField(notice, "id"))).toEqual(["bash_unknown_format", "bash_no_record"])
  })

  test.each([
    ["one handle", (shellJobsRoot: string) => join(shellJobsRoot, "bash_unreadable", "handle.json"), ["bash_no_record"]],
    ["the whole directory", (shellJobsRoot: string) => shellJobsRoot, []],
  ] as const)("#given %s that cannot be read #when a later process claims the session #then only what depends on it is told as unchecked, and every other job as ever", async (_case, unreadable, lostCommands) => {
    // given
    const root = mkdtempSync(join(tmpdir(), "omo-running-jobs-wiring-"))
    roots.push(root)
    const shellJobsRoot = join(root, "shell-jobs")
    mkdirSync(join(shellJobsRoot, "bash_unreadable"), { recursive: true })
    writeFileSync(join(shellJobsRoot, "bash_unreadable", "handle.json"), JSON.stringify({ version: 2, ready: true }))
    const notices: string[] = []
    const backgroundManager = {
      listUnfinishedTasks: () => [{ id: "bg_1", parentSessionId: "ses_p", description: "count", agent: "explore", sessionId: "ses_child", prompt: "count", status: "running" }],
      queueSessionNotice: async (_session: string, notice: string) => {
        notices.push(notice)
      },
    }
    const command = { sessionID: "ses_p", command: "make", outputPath: "/tmp/b", startedAt: 0, timeoutMs: null }
    createRunningJobsLedger({
      root, backgroundManager, argv: [],
      monitorManager: { listRunning: () => [{ id: "mon_1", parentSessionId: "ses_p", label: "ticks", command: "tail -f x", startedAt: new Date(0) }] },
      bashBackgroundManager: { listAll: () => ["bash_unreadable", "bash_no_record"].map((id) => ({ ...command, id })) },
    }).flush()
    const path = unreadable(shellJobsRoot)
    chmodSync(path, 0o000)

    // when
    try {
      await createRunningJobsLedger({
        root, shellJobsRoot, backgroundManager, argv: [], isAlive: () => false, pid: process.pid + 1, bashBackgroundManager: { listAll: () => [] },
      }).claimSession("ses_p")
    } finally {
      chmodSync(path, 0o700)
    }

    // then
    const told = (call: string, status: RegExp) => notices.filter((notice) =>
      noticeField(notice, "call") === call && status.test(noticeField(notice, "status") ?? "")).map((notice) => noticeField(notice, "id"))
    expect(told("background_task", /^lost/)).toEqual(["bg_1"])
    expect(told("vibeterm_monitor_event", /^lost/)).toEqual(["mon_1"])
    expect(told("vibeterm_bash_exit", /^lost/)).toEqual([...lostCommands])
    expect(told("vibeterm_bash_exit", /^not known/)).toEqual(["bash_unreadable", "bash_no_record"].filter((id) => !(lostCommands as readonly string[]).includes(id)))
    expect(notices).toHaveLength(4)
    const unchecked = notices.find((notice) => noticeField(notice, "status")?.startsWith("not known")) ?? ""
    expect(noticeField(unchecked, "output_so_far")).toBe("/tmp/b")
    expect(unchecked).not.toContain("run_in_background=true")
  })

  test("#given a ledger that knows surviving commands #then other plugins of this process can see that", () => {
    const root = mkdtempSync(join(tmpdir(), "omo-running-jobs-wiring-"))
    roots.push(root)
    const announced = Symbol.for("oh-my-openagent.shell-jobs.v2")
    Reflect.deleteProperty(globalThis, announced)
    createRunningJobsLedger({
      root, argv: [], bashBackgroundManager: { listAll: () => [] },
      backgroundManager: { listUnfinishedTasks: () => [], queueSessionNotice: async () => {} },
    })
    expect(Reflect.get(globalThis, announced)).toBe(true)
  })

  test("#given a pending task #then it is recorded with its prompt and no child session", () => {
    const root = mkdtempSync(join(tmpdir(), "omo-running-jobs-wiring-"))
    roots.push(root)
    const ledger = createRunningJobsLedger({
      root,
      backgroundManager: {
        listUnfinishedTasks: () => [
          {
            id: "bg_2",
            parentSessionId: "ses_p",
            description: "later",
            agent: "explore",
            queuedAt: new Date(0),
            prompt: "count",
            status: "pending",
          },
        ],
        queueSessionNotice: async () => {},
      },
      bashBackgroundManager: { listAll: () => [] },
      argv: [],
    })
    ledger.flush()
    expect(JSON.parse(readFileSync(join(root, "ses_p.json"), "utf8")).jobs[0]).toMatchObject({
      kind: "task",
      prompt: "count",
      startedAt: "1970-01-01T00:00:00.000Z",
    })
  })

  test("#given a finished task whose parent wake is not delivered yet #when flushed #then the session keeps its record, and a later process delivers the wake's notices again", async () => {
    // given
    const root = mkdtempSync(join(tmpdir(), "omo-running-jobs-wiring-"))
    roots.push(root)
    const notice = "<system-reminder>\n[BACKGROUND TASK COMPLETED]\n<task-id>bg_7e6b181a</task-id>\n</system-reminder>"
    const ledger = createRunningJobsLedger({
      root,
      backgroundManager: {
        listUnfinishedTasks: () => [],
        listUndeliveredParentWakes: () => [{ sessionID: "ses_p", notifications: [notice], queuedAt: 0 }],
        queueSessionNotice: async () => {},
      },
      bashBackgroundManager: { listAll: () => [] },
      argv: [],
    })

    // when
    ledger.flush()

    // then
    const jobs = JSON.parse(readFileSync(join(root, "ses_p.json"), "utf8")).jobs
    expect(jobs).toEqual([
      {
        kind: "wake",
        id: "wake_ses_p",
        sessionId: "ses_p",
        description: "1 undelivered background notice",
        startedAt: "1970-01-01T00:00:00.000Z",
        notifications: [notice],
      },
    ])

    // when
    const notices: Array<[string, string]> = []
    const next = createRunningJobsLedger({
      root,
      backgroundManager: {
        listUnfinishedTasks: () => [],
        queueSessionNotice: async (s, n) => {
          notices.push([s, n])
        },
      },
      bashBackgroundManager: { listAll: () => [] },
      argv: [],
      isAlive: () => false,
      pid: process.pid + 1,
    })
    next.claimSession("ses_p")
    await Promise.resolve()

    // then
    expect(notices).toHaveLength(1)
    expect(notices[0]?.[0]).toBe("ses_p")
    expect(noticeField(notices[0]?.[1] ?? "", "call")).toBe("background_reminder")
    expect(notices[0]?.[1]).toContain("<task-id>bg_7e6b181a</task-id>")
  })

  test("#given a finished monitor with output its session has not read #when the process ends #then a later process delivers that output", async () => {
    // given
    const root = mkdtempSync(join(tmpdir(), "omo-monitor-output-"))
    roots.push(root)
    const common = { root, argv: [], isAlive: () => false, bashBackgroundManager: { listAll: () => [] } }
    const notices = ["[MONITOR EVENT] one", "[MONITOR ENDED] two"]
    createRunningJobsLedger({
      ...common,
      backgroundManager: {
        listUnfinishedTasks: () => [],
        listUndeliveredParentWakes: () => [{ sessionID: "ses_p", notifications: ["Task finished"], queuedAt: 0 }],
        queueSessionNotice: async () => {},
      },
      monitorManager: {
        listRunning: () => [],
        listUndelivered: () => [{ id: "mon_1", parentSessionId: "ses_p", label: "ticks", queuedAt: 0, notices, outputFile: "/tmp/m" }],
      },
    }).flush()

    // then
    const { jobs } = JSON.parse(readFileSync(join(root, "ses_p.json"), "utf8"))
    expect(jobs.map(({ id }: { id: string }) => id)).toEqual(["wake_ses_p", "wake_mon_1"])
    expect(jobs[1]).toEqual({
      kind: "wake",
      id: "wake_mon_1",
      sessionId: "ses_p",
      description: "2 undelivered notices of monitor \"ticks\"",
      startedAt: "1970-01-01T00:00:00.000Z",
      notifications: notices,
      outputPath: "/tmp/m",
    })

    // when
    const replayed: string[] = []
    await createRunningJobsLedger({
      ...common,
      pid: process.pid + 1,
      backgroundManager: {
        listUnfinishedTasks: () => [],
        queueSessionNotice: async (_id, notice) => { replayed.push(notice) },
      },
    }).claimSession("ses_p")

    // then
    expect(replayed).toHaveLength(2)
    expect(noticeField(replayed[1] ?? "", "call")).toBe("background_reminder")
    expect(replayed[1]).toEndWith("--- notice 1 of 2 ---\n\n[MONITOR EVENT] one\n\n--- notice 2 of 2 ---\n\n[MONITOR ENDED] two")
  })

  test("a notice still owed after several restarts carries the undelivered header once", async () => {
    // given
    const root = mkdtempSync(join(tmpdir(), "omo-repeated-restarts-"))
    roots.push(root)
    // The second was sent again once before, by an OpenCode that wrote the older form.
    let owed = ["Monitor \"ticks\" ended", "<system-reminder>\n[BACKGROUND NOTICE UNDELIVERED]\nSent again.\n</system-reminder>\nChild session paused"]

    for (let restart = 1; restart <= 3; restart++) {
      const common = { root, argv: [], isAlive: () => false, bashBackgroundManager: { listAll: () => [] } }
      createRunningJobsLedger({ ...common, pid: process.pid + restart, backgroundManager: {
        listUnfinishedTasks: () => [], queueSessionNotice: async () => {},
        listUndeliveredParentWakes: () => [{ sessionID: "ses_away", notifications: owed }],
      } }).flush()
      const replayed: string[] = []

      // when
      await createRunningJobsLedger({ ...common, pid: process.pid + restart + 1, backgroundManager: {
        listUnfinishedTasks: () => [], queueSessionNotice: async (_id, notice) => { replayed.push(notice) },
      } }).claimSession("ses_away")

      // then
      expect(replayed).toHaveLength(1)
      expect(replayed[0]?.split("background_reminder")).toHaveLength(2)
      const held = ["Monitor \"ticks\" ended", "Child session paused", ...(restart > 1 ? ["A newer notice"] : [])]
      expect(replayed[0]).toEndWith(`\n\n---\n\n${held.map((text, index) => `--- notice ${index + 1} of ${held.length} ---\n\n${text}`).join("\n\n")}`)
      owed = restart === 1 ? [...replayed, "A newer notice"] : replayed
    }
  })

  test("a mixed wake restores its keyed legacy receipt instead of replaying the notice", async () => {
    const root = mkdtempSync(join(tmpdir(), "omo-mixed-wake-wiring-"))
    roots.push(root)
    const legacy = "Legacy background result"
    const run = "<system-reminder>\n[BACKGROUND TASK COMPLETED]\n<run-id>6fef89d4-8bb2-4e7e-81d8-4217d7d3ee33</run-id>\n</system-reminder>"
    const receipt = { notice: legacy, part: { key: "legacy-key", text: legacy }, shouldReply: true, dispatchedAt: 1 }
    const common = { root, argv: [], isAlive: () => false, bashBackgroundManager: { listAll: () => [] } }
    const first = createRunningJobsLedger({ ...common, backgroundManager: {
      listUnfinishedTasks: () => [], queueSessionNotice: async () => {},
      listUndeliveredParentWakes: () => [{ sessionID: "ses_mixed", notifications: [run, legacy], receipts: [receipt] }],
    } })
    first.flush()
    const transfers: unknown[] = []
    const replays: string[] = []
    const reopenedManager = {
      listUnfinishedTasks: () => [], queueSessionNotice: async (_id: string, notice: string) => { replays.push(notice) },
      restoreParentWakeReceipt: (sessionID: string, received: typeof receipt) => { transfers.push([sessionID, received]) },
    }
    const reopened = createRunningJobsLedger({ ...common, pid: process.pid + 1, backgroundManager: reopenedManager })
    await reopened.claimSession("ses_mixed")
    expect(replays).toEqual([])
    expect(transfers).toEqual([["ses_mixed", receipt]])
  })
})
