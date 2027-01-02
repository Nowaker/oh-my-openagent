import { describe, expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { TaskRunStore, type TaskRunRecord } from "../running-jobs/task-run-store"
import { noticeField, noticeJobs } from "@oh-my-opencode/utils/background-notice"
import { RUN_ADOPTION_RETRIES } from "./constants"
import { buildBackgroundTaskNotificationText, mergeAnalysisNotices } from "./background-task-notification-template"
import { ParentHistoryChanges } from "./parent-wake-history-changes"
import { identifyRunWakePart, runWakePromptPart } from "./parent-wake-run-notice"
import type { ParentWakeSessionMessage } from "./parent-wake-session-message"
import { TaskRunRecovery } from "./task-run-recovery"
import { TaskWorkerOwnership } from "./task-worker-ownership"

const directory = "/scratch/project"
const parent = "ses_parent"
const deadOwner = { owner: { id: crypto.randomUUID(), hostname: hostname(), port: 9 }, ownerProcess: { pid: 999_999_999, start: "gone" } }
const newOwner = { owner: { id: crypto.randomUUID(), hostname: hostname(), port: 10 } }

async function inScratchData(run: () => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), "omo-adoption-"))
  const previous = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = home
  try {
    await run()
  } finally {
    if (previous === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
}

function run(child: string, over: Partial<TaskRunRecord> = {}): TaskRunRecord {
  return {
    version: 1, runId: crypto.randomUUID(), parentSessionId: parent, taskId: `bg_${child}`, childSessionId: child, directory,
    description: `Child ${child}`, agent: "explore", startedAt: 1_000, adoptAtStart: true, ...deadOwner, ...over,
  }
}

type Seen = { adopted: string[]; notices: string[]; read?: string[]; stopped?: string[] }

/** What the SDK returns for a session that no longer exists. */
const GONE = { error: { name: "NotFoundError" }, response: { status: 404 } }

function recovery(statuses: Record<string, unknown>, seen: Seen, sessions: Record<string, unknown> = {}) {
  return new TaskRunRecovery({
    client: unsafeTestValue({ session: {
      status: async () => ({ data: statuses }),
      get: async ({ path }: { path: { id: string } }) => sessions[path.id] === GONE ? GONE : { data: sessions[path.id] ?? { id: path.id, time: {} } },
      messages: async ({ path }: { path: { id: string } }) => {
        seen.read?.push(path.id)
        return { data: [] }
      },
      abort: async ({ path }: { path: { id: string } }) => {
        seen.stopped?.push(path.id)
        return { data: true }
      },
    } }),
    directory,
    ownerIdentity: async () => newOwner,
    queue: async (_sessionID, notice) => { seen.notices.push(notice) },
    hasPendingWake: () => false,
    adopt: async (record) => {
      seen.adopted.push(record.childSessionId ?? "")
      return true
    },
  })
}

test("at owner start a run whose owner died is adopted while its child still works or waits, and reported interrupted once it stopped", () => inScratchData(async () => {
  const store = new TaskRunStore()
  const records = { busy: run("ses_busy"), parked: run("ses_parked"), stopped: run("ses_stopped") }
  for (const record of Object.values(records)) store.write(record)
  const seen: Seen = { adopted: [], notices: [] }
  const statuses = {
    ses_busy: { type: "busy" },
    ses_parked: { type: "idle", paused: { at: 1, state: "paused", source: { kind: "api", client: "no_routable_account" } } },
    ses_stopped: { type: "idle" },
  }
  const recovering = recovery(statuses, seen)
  await recovering.startup(parent)
  recovering.close()

  expect(seen.adopted.sort()).toEqual(["ses_busy", "ses_parked"])
  expect(seen.notices).toHaveLength(1)
  expect(seen.notices[0]).toContain("\nstatus: interrupted\n")
  expect(seen.notices[0]).toContain(records.stopped.taskId)
  for (const record of [records.busy, records.parked]) {
    const claimed = store.read(parent, record.runId)
    expect(claimed?.owner.id).toBe(newOwner.owner.id)
    expect(claimed?.terminal).toBeUndefined()
  }
}))

test("at owner start a record from before adoption, a live owner, another machine's owner and a gone parent are all left alone", () => inScratchData(async () => {
  const store = new TaskRunStore()
  const live = new TaskWorkerOwnership(async () => "owned")
  const liveOwner = await live.open()
  try {
    const { adoptAtStart: _marker, ...legacy } = run("ses_legacy")
    const records = [
      legacy,
      run("ses_live", { owner: liveOwner, ownerProcess: undefined }),
      run("ses_elsewhere", { owner: { ...deadOwner.owner, hostname: "another-machine" } }),
      run("ses_orphan", { parentSessionId: "ses_gone_parent" }),
      run("ses_archived", { parentSessionId: "ses_archived_parent" }),
    ]
    for (const record of records) store.write(record)
    const seen: Seen = { adopted: [], notices: [] }
    const statuses = Object.fromEntries(records.map((record) => [record.childSessionId, { type: "idle" }]))
    const recovering = recovery(statuses, seen, { ses_gone_parent: GONE, ses_archived_parent: { id: "ses_archived_parent", time: { archived: 5 } } })
    for (const opened of new Set(records.map(({ parentSessionId }) => parentSessionId))) await recovering.startup(opened)
    recovering.close()

    expect(seen).toEqual({ adopted: [], notices: [] })
    for (const record of records) expect(store.read(record.parentSessionId, record.runId)).toEqual(record)
  } finally {
    live.close()
  }
}))

test("an owner that opened one session leaves another session's runs and history alone", () => inScratchData(async () => {
  const store = new TaskRunStore()
  const other = [run("ses_other_busy", { parentSessionId: "ses_other" }), run("ses_other_stopped", { parentSessionId: "ses_other" })]
  const own = run("ses_own_busy")
  for (const record of [...other, own]) store.write(record)
  const seen: Seen = { adopted: [], notices: [], read: [] }
  const recovering = recovery({ ses_other_busy: { type: "busy" }, ses_other_stopped: { type: "idle" }, ses_own_busy: { type: "busy" } }, seen)
  await recovering.startup(parent)
  recovering.close()

  expect(seen).toEqual({ adopted: ["ses_own_busy"], notices: [], read: [parent] })
  for (const record of other) expect(store.read(record.parentSessionId, record.runId)).toEqual(record)
}))

test("two owners starting at once adopt one child once", () => inScratchData(async () => {
  const record = run("ses_contended")
  new TaskRunStore().write(record)
  const seen: Seen = { adopted: [], notices: [] }
  const statuses = { ses_contended: { type: "busy" } }
  const first = recovery(statuses, seen)
  const second = recovery(statuses, seen)
  await Promise.all([first.startup(parent), second.startup(parent)])
  first.close()
  second.close()

  expect(seen.adopted).toEqual(["ses_contended"])
  expect(seen.notices).toEqual([])
}))

test("a run whose adoption fails is reported interrupted, not left unowned", () => inScratchData(async () => {
  const record = run("ses_unadoptable")
  new TaskRunStore().write(record)
  const seen: Seen = { adopted: [], notices: [] }
  const recovering = new TaskRunRecovery({
    client: unsafeTestValue({ session: {
      status: async () => ({ data: { ses_unadoptable: { type: "busy" } } }),
      get: async ({ path }: { path: { id: string } }) => ({ data: { id: path.id, time: {} } }),
      messages: async () => ({ data: [] }),
    } }),
    directory,
    ownerIdentity: async () => newOwner,
    queue: async (_sessionID, notice) => { seen.notices.push(notice) },
    hasPendingWake: () => false,
    adopt: async () => false,
  })
  await recovering.startup(parent)
  recovering.close()

  expect(seen.notices).toHaveLength(1)
  expect(seen.notices[0]).toContain("\nstatus: interrupted\n")
}))

test("recovery that parent activity starts still waits for a working child to stop instead of adopting it", () => inScratchData(async () => {
  const record = run("ses_still_working")
  new TaskRunStore().write(record)
  const seen: Seen = { adopted: [], notices: [] }
  const recovering = recovery({ ses_still_working: { type: "busy" } }, seen)
  await recovering.recover(parent)
  recovering.close()

  expect(seen).toEqual({ adopted: [], notices: [] })
  expect(new TaskRunStore().read(parent, record.runId)).toEqual(record)
}))

/** Holds the recovery's 5 s retry timers so a test runs them itself; every other timer runs as usual. */
function heldRetries() {
  const real = globalThis.setTimeout
  const pending: Array<() => void> = []
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms !== 5_000) return real(callback, ms, ...rest)
    pending.push(callback)
    return { unref() { return this }, [Symbol.toPrimitive]: () => 0 }
  }) as unknown as typeof setTimeout)
  return { pending, [Symbol.dispose]: () => spy.mockRestore() }
}

async function runRetries(recovering: TaskRunRecovery, retries: ReturnType<typeof heldRetries>, parentSessionId = parent) {
  let runs = 0
  while (retries.pending.length > 0 && runs < 100) {
    retries.pending.shift()?.()
    runs++
    await recovering["checking"].get(parentSessionId)
  }
  return runs
}

test("a startup pass that has to wait retries as a startup pass: it adopts its own records and leaves older ones alone", () => inScratchData(async () => {
  using retries = heldRetries()
  const store = new TaskRunStore()
  const { adoptAtStart: _marker, ...legacy } = run("ses_old_done")
  const current = run("ses_new_busy")
  store.write(legacy)
  store.write(current)
  const seen: Seen = { adopted: [], notices: [] }
  let historyFailed = false
  const recovering = new TaskRunRecovery({
    client: unsafeTestValue({ session: {
      status: async () => ({ data: { ses_old_done: { type: "idle" }, ses_new_busy: { type: "busy" } } }),
      get: async ({ path }: { path: { id: string } }) => ({ data: { id: path.id, time: {} } }),
      messages: async () => {
        if (historyFailed) return { data: [] }
        historyFailed = true
        return { error: { name: "UnknownError" }, response: { status: 500 } }
      },
    } }),
    directory,
    ownerIdentity: async () => newOwner,
    queue: async (_sessionID, notice) => { seen.notices.push(notice) },
    hasPendingWake: () => false,
    adopt: async (record) => {
      seen.adopted.push(record.childSessionId ?? "")
      return true
    },
  })
  await recovering.startup(parent)
  await runRetries(recovering, retries)
  recovering.close()

  expect(seen).toEqual({ adopted: ["ses_new_busy"], notices: [] })
  expect(store.read(parent, legacy.runId)).toEqual(legacy)
}))

test.each(["status", "parent", "history"] as const)("one failed %s read at start is retried as a startup pass, and the busy child is adopted", (failing) => inScratchData(async () => {
  using retries = heldRetries()
  new TaskRunStore().write(run("ses_flaky"))
  const seen: Seen = { adopted: [], notices: [] }
  const failOnce = (what: typeof failing, ok: unknown) => {
    let failed = false
    return async () => {
      if (failing !== what || failed) return ok
      failed = true
      return { error: { name: "UnknownError" }, response: { status: 500 } }
    }
  }
  const recovering = new TaskRunRecovery({
    client: unsafeTestValue({ session: {
      status: failOnce("status", { data: { ses_flaky: { type: "busy" } } }),
      get: failOnce("parent", { data: { id: parent, time: {} } }),
      messages: failOnce("history", { data: [] }),
    } }),
    directory,
    ownerIdentity: async () => newOwner,
    queue: async (_sessionID, notice) => { seen.notices.push(notice) },
    hasPendingWake: () => false,
    adopt: async (record) => {
      seen.adopted.push(record.childSessionId ?? "")
      return true
    },
  })
  await recovering.startup(parent)
  await runRetries(recovering, retries)
  recovering.close()

  expect(seen).toEqual({ adopted: ["ses_flaky"], notices: [] })
}))

test("runs no pass can act on yet do not make recovery read the parent", () => inScratchData(async () => {
  using _retries = heldRetries()
  const store = new TaskRunStore()
  const live = new TaskWorkerOwnership(async () => "owned")
  const liveOwner = await live.open()
  try {
    const waiting = [
      run("ses_live", { owner: liveOwner, ownerProcess: undefined }),
      run("ses_elsewhere", { owner: { ...deadOwner.owner, hostname: "another-machine" } }),
      run("ses_paused"),
    ]
    for (const record of waiting) store.write(record)
    const seen: Seen = { adopted: [], notices: [], read: [] }
    const recovering = recovery({ ses_paused: { type: "idle", paused: { at: 1 } }, ses_live: { type: "idle" }, ses_elsewhere: { type: "idle" } }, seen)
    recovering.start({ id: "bg_own", runId: crypto.randomUUID(), parentSessionId: parent, parentMessageId: "msg_parent", sessionId: "ses_own",
      agent: "explore", description: "Own", prompt: "Read", status: "running" }, newOwner)
    await recovering.recover(parent)
    await recovering.recover(parent)
    recovering.close()

    expect(seen).toEqual({ adopted: [], notices: [], read: [] })
    for (const record of waiting) expect(store.read(parent, record.runId)).toEqual(record)
  } finally {
    live.close()
  }
}))

test("a run whose owner goes away while the parent is read is reported by the next pass", () => inScratchData(async () => {
  using retries = heldRetries()
  const leaving = new TaskWorkerOwnership(async () => "owned")
  const stopped = run("ses_stopped"), left = run("ses_left", { owner: await leaving.open(), ownerProcess: undefined })
  for (const record of [stopped, left]) new TaskRunStore().write(record)
  const reports: string[] = []
  let reads = 0
  const recovering = new TaskRunRecovery({
    client: unsafeTestValue({ session: {
      status: async () => ({ data: {} }),
      get: async () => ({ data: { id: parent, time: {} } }),
      messages: async () => {
        if (reads++ === 0) leaving.close()
        return { data: [] }
      },
    } }),
    directory, ownerIdentity: async () => newOwner, hasPendingWake: () => false,
    queue: async (_sessionID, notice) => { reports.push(notice) },
  })
  await recovering.recover(parent)
  expect(reports.some((notice) => notice.includes(stopped.taskId))).toBe(true)
  expect(reports.some((notice) => notice.includes(left.taskId))).toBe(false)
  expect(retries.pending.length).toBeGreaterThan(0)
  retries.pending.shift()?.()
  await recovering["checking"].get(parent)
  recovering.close()

  expect(reports.some((notice) => notice.includes(left.taskId))).toBe(true)
  expect(new TaskRunStore().read(parent, left.runId)?.terminal?.notification).toContain("\nstatus: interrupted\n")
}))

test.each(["works", "fails"] as const)("a run whose owner goes away during a read that %s is reported although the retries had run out", (reading) => inScratchData(async () => {
  using retries = heldRetries()
  const leaving = new TaskWorkerOwnership(async () => "owned")
  const store = new TaskRunStore()
  const left = run("ses_left", { owner: await leaving.open(), ownerProcess: undefined }), stopped = run("ses_stopped")
  store.write(left)
  const reports: string[] = []
  let reads = 0
  const recovering = new TaskRunRecovery({
    client: unsafeTestValue({ session: {
      status: async () => ({ data: {} }),
      get: async () => ({ data: { id: parent, time: {} } }),
      messages: async () => {
        leaving.close()
        return reads++ === 0 && reading === "fails" ? { error: { name: "UnknownError" }, response: { status: 500 } } : { data: [] }
      },
    } }),
    directory, ownerIdentity: async () => newOwner, hasPendingWake: () => false,
    queue: async (_sessionID, notice) => { reports.push(notice) },
  })
  const reported = (record: TaskRunRecord) => reports.some((notice) => notice.includes(record.taskId))
  await recovering.recover(parent)
  await runRetries(recovering, retries)
  expect(retries.pending).toEqual([])
  store.write(stopped)
  await recovering.recover(parent)
  expect([reported(stopped), reported(left)]).toEqual([reading === "works", false])

  expect(retries.pending).toHaveLength(1)
  retries.pending.shift()?.()
  await recovering["checking"].get(parent)
  recovering.close()
  expect([reported(stopped), reported(left)]).toEqual([true, true])
}))

test("a child that works before every read and rests after it gets one extra pass, not a new round of retries", () => inScratchData(async () => {
  using retries = heldRetries()
  const store = new TaskRunStore()
  const resting = run("ses_resting")
  store.write(resting)
  const child = { type: "busy" }
  const recovering = new TaskRunRecovery({
    client: unsafeTestValue({ session: {
      status: async () => ({ data: { ses_resting: { ...child } } }),
      get: async () => {
        child.type = "busy"
        return { data: { id: parent, time: {} } }
      },
      messages: async () => {
        child.type = "idle"
        return { data: [] }
      },
    } }),
    directory, ownerIdentity: async () => newOwner, hasPendingWake: () => false, queue: async () => {},
  })
  await recovering.recover(parent)
  await runRetries(recovering, retries)
  store.write(run("ses_stopped"))
  await recovering.recover(parent)
  expect(retries.pending).toHaveLength(1)
  expect(await runRetries(recovering, retries)).toBe(1)
  await recovering.recover(parent)
  recovering.close()

  expect(retries.pending).toEqual([])
  expect(store.read(parent, resting.runId)).toEqual(resting)
}))

test("a run whose child starts a turn while the parent is read is not reported interrupted", () => inScratchData(async () => {
  using _retries = heldRetries()
  const record = run("ses_resumed")
  new TaskRunStore().write(record)
  const read: string[] = []
  const seen: Seen = { adopted: [], notices: [], read }
  const recovering = recovery({ get ses_resumed() { return { type: read.length > 0 ? "busy" : "idle" } } }, seen)
  await recovering.recover(parent)
  recovering.close()

  expect(seen).toEqual({ adopted: [], notices: [], read: [parent] })
  expect(new TaskRunStore().read(parent, record.runId)).toEqual(record)
}))

/** A lone recovery whose child is busy, for a test that changes the run's owner between its passes. */
async function startAndRetry(record: TaskRunRecord, between: () => void | Promise<void>) {
  using retries = heldRetries()
  const seen: Seen = { adopted: [], notices: [] }
  const recovering = recovery({ [record.childSessionId ?? ""]: { type: "busy" } }, seen)
  await recovering.startup(parent)
  const atStart = [...seen.adopted]
  await between()
  const runs = await runRetries(recovering, retries)
  recovering.close()
  return { atStart, runs, seen }
}

test("a run whose owner is still going away at start is adopted once that owner is gone", () => inScratchData(async () => {
  const leaving = new TaskWorkerOwnership(async () => "owned")
  const record = run("ses_owner_leaving", { owner: await leaving.open(), ownerProcess: undefined })
  new TaskRunStore().write(record)

  const { atStart, seen } = await startAndRetry(record, () => leaving.close())

  expect(atStart).toEqual([])
  expect(seen).toEqual({ adopted: ["ses_owner_leaving"], notices: [] })
  expect(new TaskRunStore().read(parent, record.runId)?.owner.id).toBe(newOwner.owner.id)
}))

test("a run whose owner lives on keeps it through every startup retry", () => inScratchData(async () => {
  const live = new TaskWorkerOwnership(async () => "owned")
  const record = run("ses_owner_lives", { owner: await live.open(), ownerProcess: undefined })
  new TaskRunStore().write(record)
  try {
    const { runs, seen } = await startAndRetry(record, () => {})

    expect(runs).toBe(RUN_ADOPTION_RETRIES)
    expect(seen).toEqual({ adopted: [], notices: [] })
    expect(new TaskRunStore().read(parent, record.runId)).toEqual(record)
  } finally {
    live.close()
  }
}))

test.each([["working", { type: "busy" }], ["stopped", { type: "idle" }]] as const)("a claim at start that finds the run of a %s child locked is tried again", (_name, status) => inScratchData(async () => {
  using retries = heldRetries()
  const record = run("ses_locked")
  new TaskRunStore().write(record)
  const seen: Seen = { adopted: [], notices: [] }
  const recovering = recovery({ ses_locked: status }, seen)
  const store = recovering["store"]
  const claim = store.claim.bind(store)
  let refused = 0
  store.claim = async (...args) => (refused++ === 0 ? false : claim(...args))
  await recovering.startup(parent)
  const atStart = { adopted: [...seen.adopted], notices: seen.notices.length }
  retries.pending.shift()?.()
  await recovering["checking"].get(parent)
  recovering.close()

  expect(atStart).toEqual({ adopted: [], notices: 0 })
  expect(seen.adopted).toEqual(status.type === "busy" ? ["ses_locked"] : [])
  expect(seen.notices.map((notice) => notice.includes("\nstatus: interrupted\n"))).toEqual(status.type === "busy" ? [] : [true])
}))

test("two owners that both retry after the old one is gone adopt its child once", () => inScratchData(async () => {
  using retries = heldRetries()
  const leaving = new TaskWorkerOwnership(async () => "owned")
  new TaskRunStore().write(run("ses_contended_later", { owner: await leaving.open(), ownerProcess: undefined }))
  const seen: Seen = { adopted: [], notices: [] }
  const statuses = { ses_contended_later: { type: "busy" } }
  const both = [recovery(statuses, seen), recovery(statuses, seen)]
  // Each has an identity of its own, and the one that adopts answers for its run from then on, as a live owner does.
  const responders = both.map(() => new TaskWorkerOwnership(async () => "owned"))
  const owners = await Promise.all(responders.map((responder) => responder.open()))
  for (const [index, recovering] of both.entries()) Object.assign(recovering["deps"], { ownerIdentity: async () => ({ owner: owners[index] }) })
  try {
    await Promise.all(both.map((recovering) => recovering.startup(parent)))
    leaving.close()
    for (let round = 0; retries.pending.length > 0 && round < 100; round++) {
      for (const retry of retries.pending.splice(0)) retry()
      await Promise.all(both.map((recovering) => recovering["checking"].get(parent)))
    }
  } finally {
    for (const recovering of both) recovering.close()
    leaving.close()
    for (const responder of responders) responder.close()
  }

  expect(seen).toEqual({ adopted: ["ses_contended_later"], notices: [] })
  expect(owners.map(({ id }) => id)).toContain(new TaskRunStore().list(parent)[0]?.owner.id ?? "none")
}))

test("a startup pass that keeps failing gives up after its retries and leaves the run to parent activity", () => inScratchData(async () => {
  using retries = heldRetries()
  const record = run("ses_unreachable")
  new TaskRunStore().write(record)
  const seen: Seen = { adopted: [], notices: [] }
  const recovering = new TaskRunRecovery({
    client: unsafeTestValue({ session: {
      status: async () => ({ error: { name: "UnknownError" }, response: { status: 500 } }),
      get: async () => ({ data: { id: parent, time: {} } }),
      messages: async () => ({ data: [] }),
    } }),
    directory,
    ownerIdentity: async () => newOwner,
    queue: async (_sessionID, notice) => { seen.notices.push(notice) },
    hasPendingWake: () => false,
    adopt: async () => true,
  })
  await recovering.startup(parent)
  const runs = await runRetries(recovering, retries)
  recovering.close()

  expect(runs).toBe(RUN_ADOPTION_RETRIES)
  expect(seen).toEqual({ adopted: [], notices: [] })
  expect(new TaskRunStore().read(parent, record.runId)).toEqual(record)
}))

describe("the looks of one look_at call that an earlier process left", () => {
  const SOL = "openai/gpt-6.2-sol"
  const OPUS = "anthropic/claude-opus-5-6"
  const look = (child: string, asked: string, over: Partial<TaskRunRecord> = {}) =>
    run(child, { analysis: { group: "grp_1", asked, of: 3, missing: ["openai/gpt-9 is not available"] }, wake: "each", startedAt: Date.now(), ...over })
  const answered = (record: TaskRunRecord, text: string): TaskRunRecord => ({ ...record, terminal: { shouldReply: true, notification: buildBackgroundTaskNotificationText({
    task: { id: record.taskId, runId: record.runId, description: record.description, status: "completed", analysis: record.analysis },
    duration: "9s", statusText: "COMPLETED", allComplete: true, remainingCount: 0, result: { text, truncated: false, answeredBy: record.analysis?.asked },
  }) } })

  test("come as one notice: the finished report whole, and the one that still ran stopped and named", () => inScratchData(async () => {
    const done = answered(look("ses_done", SOL), "the button\n\n---\n\nis missing")
    const cut = look("ses_cut", OPUS)
    for (const record of [done, cut]) new TaskRunStore().write(record)
    const seen: Seen = { adopted: [], notices: [], stopped: [] }
    const recovering = recovery({ ses_done: { type: "idle" }, ses_cut: { type: "idle", paused: { at: 1, state: "paused", source: { kind: "tui" } } } }, seen)
    await recovering.startup(parent)
    recovering.close()

    expect(seen).toMatchObject({ adopted: [], stopped: ["ses_cut"] })
    expect(seen.notices).toHaveLength(1)
    const [notice = ""] = seen.notices
    expect(noticeField(notice, "answered")).toBe("1 of 3 models")
    expect(noticeField(notice, "not_asked")).toContain("openai/gpt-9")
    expect(noticeField(notice, "status")).toContain("1 completed")
    expect(new Set(noticeJobs(notice).flatMap(({ runs }) => runs))).toEqual(new Set([done.runId, cut.runId]))
    expect(noticeJobs(notice).map(({ id, fields }) => [id, fields.status, fields.model ?? fields.asked]).sort()).toEqual([
      ["bg_ses_cut", "interrupted", OPUS], ["bg_ses_done", "completed", SOL],
    ])
    // Where the caller can read what the interrupted one had written.
    expect(noticeJobs(notice).find(({ id }) => id === "bg_ses_cut")?.fields.session).toBe("ses_cut")
    expect(notice).toEndWith(`--- bg_ses_done, ${SOL} ---\n\nthe button\n\n---\n\nis missing`)
  }))

  test("wait for each other: nothing is sent while one of them cannot be taken over yet", () => inScratchData(async () => {
    const live = new TaskWorkerOwnership(async () => "owned")
    try {
      const records = [answered(look("ses_done", SOL), "a"), look("ses_live", OPUS, { owner: await live.open(), ownerProcess: undefined })]
      for (const record of records) new TaskRunStore().write(record)
      const seen: Seen = { adopted: [], notices: [], stopped: [] }
      const recovering = recovery({}, seen)
      await recovering.startup(parent)
      expect(seen).toEqual({ adopted: [], notices: [], stopped: [] })

      live.close()
      await recovering.startup(parent)
      recovering.close()
      expect(seen.notices).toHaveLength(1)
    } finally {
      live.close()
    }
  }))
})

/** A parent in which quiet results are stored, and a recovery that stores what it sends. */
function quietParent() {
  const rows: ParentWakeSessionMessage[] = []
  const sent: string[] = []
  const store = (notice: string) => rows.push({ info: { id: `msg_${rows.length}`, role: "user", time: { created: Date.now() } },
    parts: [{ ...runWakePromptPart(identifyRunWakePart(parent, notice), true), id: `prt_${rows.length}` }] })
  const recovering = new TaskRunRecovery({
    client: unsafeTestValue({ session: {
      status: async () => ({ data: {} }),
      get: async () => ({ data: { id: parent, time: {} } }),
      messages: async () => ({ data: structuredClone(rows) }),
    } }),
    directory, ownerIdentity: async () => newOwner, hasPendingWake: () => false, historyChanges: new ParentHistoryChanges(),
    queue: async (_sessionID, notice) => { sent.push(notice); store(notice) },
  })
  const terminalOf = ({ taskId, runId }: TaskRunRecord, shouldReply = false) => ({ shouldReply, notification: buildBackgroundTaskNotificationText({
    task: { id: taskId, runId, description: "Read", status: "completed" }, duration: "1s", statusText: "COMPLETED", allComplete: true, remainingCount: 0 }) })
  /** A run of this process that has ended. */
  const end = (shouldReply: boolean) => {
    const record = run(`ses_${crypto.randomUUID()}`, { startedAt: Date.now() })
    const task = { id: record.taskId, runId: record.runId, sessionId: record.childSessionId, parentSessionId: parent, parentMessageId: "msg_0",
      agent: "explore", description: "Read", prompt: "Read", status: "completed" as const }
    recovering.start(task, newOwner)
    const terminal = terminalOf(record, shouldReply)
    recovering.terminal(task, terminal)
    return terminal.notification
  }
  return { rows, sent, store, recovering, terminalOf, end }
}

test("checks that find only unread quiet results come to an end and leave the others their own", () => inScratchData(async () => {
  using retries = heldRetries()
  const { recovering, end, store } = quietParent()
  store(end(false))
  const runs = await runRetries(recovering, retries)
  expect(runs).toBeGreaterThan(20)
  expect(runs).toBeLessThan(30)
  expect(recovering["retries"].get(parent) ?? 0).toBeLessThanOrEqual(1)
  recovering.close()
}))

test("a run that ends starts the checks over after earlier ones had used them up", () => inScratchData(async () => {
  using retries = heldRetries()
  const { recovering, end } = quietParent()
  // Waits for its group: nothing sends it from here.
  end(true)
  await runRetries(recovering, retries)
  expect(retries.pending).toEqual([])

  end(true)
  expect(retries.pending).toHaveLength(1)
  recovering.close()
}))

test("a quiet result of an earlier process is sent again after the very prompt with which an undo takes it back", () => inScratchData(async () => {
  using retries = heldRetries()
  const { recovering, rows, sent, store, terminalOf } = quietParent()
  const record = run("ses_child", { startedAt: Date.now() })
  const terminal = terminalOf(record)
  new TaskRunStore().write({ ...record, terminal })
  store(terminal.notification)
  // Nobody can undo anything before they write, and that starts the checks.
  await recovering.startup(parent)
  expect(retries.pending).toEqual([])
  await recovering.recover(parent)
  await runRetries(recovering, retries)
  expect(sent).toEqual([])

  // OpenCode deletes the undone rows just after the prompt's own check.
  await recovering.recover(parent)
  rows.splice(0)
  recovering["deps"].historyChanges?.record({ type: "message.removed", properties: { sessionID: parent, messageID: "msg_0" } })
  await runRetries(recovering, retries)
  expect(sent).toEqual([terminal.notification])
  recovering.close()
}))

test("the quiet looks of one look_at call are sent again as one notice after an undo, and not taken for a double of the first", () => inScratchData(async () => {
  using retries = heldRetries()
  const { recovering, rows, store } = quietParent()
  const sent: Array<{ readonly notice: string; readonly shouldReply: boolean; readonly sentAgain: true | undefined }> = []
  recovering["deps"].queue = async (_sessionID, notice, shouldReply, _displaced, sentAgain) => { sent.push({ notice, shouldReply, sentAgain }); store(notice) }
  const notices = ["openai/gpt-6.2-sol", "anthropic/claude-opus-5-6"].map((asked, index) => {
    const analysis = { group: "grp_1", asked, of: 2, missing: [] }
    const record = run(`ses_look_${index}`, { analysis, startedAt: Date.now() })
    const notification = buildBackgroundTaskNotificationText({ task: { id: record.taskId, runId: record.runId, description: record.description, status: "completed", analysis },
      duration: "9s", statusText: "COMPLETED", allComplete: true, remainingCount: 0, result: { text: `seen by ${asked}`, truncated: false, answeredBy: asked } })
    new TaskRunStore().write({ ...record, terminal: { shouldReply: false, notification } })
    return notification
  })
  store(mergeAnalysisNotices(notices, { asked: "openai/gpt-6.2-sol", of: 2, missing: [] }))
  await recovering.startup(parent)
  await recovering.recover(parent)
  await runRetries(recovering, retries)
  expect(sent).toEqual([])

  await recovering.recover(parent)
  rows.splice(0)
  recovering["deps"].historyChanges?.record({ type: "message.removed", properties: { sessionID: parent, messageID: "msg_0" } })
  await runRetries(recovering, retries)
  expect(sent).toMatchObject([{ shouldReply: false, sentAgain: true }])
  expect(noticeJobs(sent[0]?.notice ?? "")).toHaveLength(2)
  recovering.close()
}))
