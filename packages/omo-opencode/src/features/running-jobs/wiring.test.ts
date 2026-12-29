import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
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
    expect(notices.map(([session, notice]) => [session, notice.split("\n")[1]])).toEqual([
      ["ses_p", "[BACKGROUND TASK LOST]"],
      ["ses_p", "[MONITOR LOST]"],
      ["ses_p", "[BASH COMMAND LOST]"],
    ])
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
    expect(notices[0]?.[1].split("\n")[1]).toBe("[BACKGROUND NOTICE UNDELIVERED]")
    expect(notices[0]?.[1]).toContain(notice)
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
    expect(replayed[1]).toContain("[BACKGROUND NOTICE UNDELIVERED]")
    expect(replayed[1]).toEndWith("[MONITOR EVENT] one\n[MONITOR ENDED] two")
  })

  test("a notice still owed after several restarts carries the undelivered header once", async () => {
    // given
    const root = mkdtempSync(join(tmpdir(), "omo-repeated-restarts-"))
    roots.push(root)
    const undelivered = "[BACKGROUND NOTICE UNDELIVERED]"
    let owed = ["Monitor \"ticks\" ended", "Child session paused"]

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
      expect(replayed[0]?.split(undelivered)).toHaveLength(2)
      expect(replayed[0]).toEndWith("</system-reminder>\nMonitor \"ticks\" ended\nChild session paused" + (restart > 1 ? "\nA newer notice" : ""))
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
