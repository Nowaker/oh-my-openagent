import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { TaskRunStore, type TaskRunRecord } from "../running-jobs/task-run-store"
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

type Seen = { adopted: string[]; notices: string[] }

function recovery(statuses: Record<string, unknown>, seen: Seen, sessions: Record<string, unknown> = {}) {
  return new TaskRunRecovery({
    client: unsafeTestValue({ session: {
      status: async () => ({ data: statuses }),
      get: async ({ path }: { path: { id: string } }) => ({ data: path.id in sessions ? sessions[path.id] : { id: path.id, time: {} } }),
      messages: async () => ({ data: [] }),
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
  await recovering.startup()
  recovering.close()

  expect(seen.adopted.sort()).toEqual(["ses_busy", "ses_parked"])
  expect(seen.notices).toHaveLength(1)
  expect(seen.notices[0]).toContain("INTERRUPTED")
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
    const recovering = recovery(statuses, seen, { ses_gone_parent: null, ses_archived_parent: { id: "ses_archived_parent", time: { archived: 5 } } })
    await recovering.startup()
    recovering.close()

    expect(seen).toEqual({ adopted: [], notices: [] })
    for (const record of records) expect(store.read(record.parentSessionId, record.runId)).toEqual(record)
  } finally {
    live.close()
  }
}))

test("two owners starting at once adopt one child once", () => inScratchData(async () => {
  const record = run("ses_contended")
  new TaskRunStore().write(record)
  const seen: Seen = { adopted: [], notices: [] }
  const statuses = { ses_contended: { type: "busy" } }
  const first = recovery(statuses, seen)
  const second = recovery(statuses, seen)
  await Promise.all([first.startup(), second.startup()])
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
  await recovering.startup()
  recovering.close()

  expect(seen.notices).toHaveLength(1)
  expect(seen.notices[0]).toContain("INTERRUPTED")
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
