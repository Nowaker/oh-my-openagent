import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { TaskRunStore, type TaskRunRecord } from "../running-jobs/task-run-store"
import { buildBackgroundTaskNotificationText } from "./background-task-notification-template"
import { ParentHistoryChanges } from "./parent-wake-history-changes"
import { ParentWakeNotifier } from "./parent-wake-notifier"
import { identifyRunWakePart, runWakePromptPart, terminalRunIDs } from "./parent-wake-run-notice"
import type { ParentWakeSessionMessage } from "./parent-wake-session-message"
import { TaskRunRecovery } from "./task-run-recovery"

const HOUR = 60 * 60_000
const directory = "/scratch/project"
const parent = "ses_parent"
const newOwner = { owner: { id: crypto.randomUUID(), hostname: hostname(), port: 10 } }
let home = ""
const previous = { data: process.env.XDG_DATA_HOME, machine: process.env.VIBETERM_MACHINE_ID }
const restore = (name: string, value: string | undefined) => {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "omo-old-results-"))
  process.env.XDG_DATA_HOME = home
  process.env.VIBETERM_MACHINE_ID = "machine-here"
})
afterEach(() => {
  jest.useRealTimers()
  restore("XDG_DATA_HOME", previous.data)
  restore("VIBETERM_MACHINE_ID", previous.machine)
  rmSync(home, { recursive: true, force: true })
})

/** A finished run a dead owner left; its child's last message ended `finishedAgo` ms ago. */
function lostRun(name: string, finishedAgo: number, shouldReply = true) {
  const runId = crypto.randomUUID()
  const child = `ses_${name}`
  const task = { id: `bg_${name}`, runId, sessionId: child, description: `Look at ${name}`, status: "completed" as const }
  const notification = buildBackgroundTaskNotificationText({ task, duration: "1s", statusText: "COMPLETED", allComplete: true,
    remainingCount: 0, result: { text: `Full text of ${name}`, truncated: false } })
  const record: TaskRunRecord = { version: 1, runId, parentSessionId: parent, taskId: task.id, childSessionId: child, directory,
    description: task.description, agent: "explore", startedAt: Date.now() - 48 * HOUR,
    owner: { id: crypto.randomUUID(), hostname: hostname(), port: 9 }, ownerProcess: { pid: 999_999_999, start: "gone" },
    terminal: { notification, shouldReply } }
  new TaskRunStore().write(record)
  return { record, notification, finishedAt: Date.now() - finishedAgo }
}

type Row = ParentWakeSessionMessage

function recoveryFor(runs: readonly ReturnType<typeof lostRun>[], parentInfo: Record<string, unknown> = {}) {
  const history: Row[] = []
  const reads = { olderPageFails: false, childFailures: 0 }
  const queued: { notice: string; shouldReply: boolean }[] = []
  const recovery = new TaskRunRecovery({
    client: unsafeTestValue({ session: {
      status: async () => ({ data: {} }),
      get: async ({ path }: { path: { id: string } }) => ({ data: { id: path.id, time: {}, ...parentInfo } }),
      messages: async ({ path, query }: { path: { id: string }; query: { before?: string } }) => {
        if (query.before !== undefined) return { error: { name: "UnknownError" } }
        const run = runs.find(({ record }) => record.childSessionId === path.id)
        if (run && reads.childFailures-- > 0) return { error: { name: "UnknownError" }, response: { status: 500 } }
        return { data: run ? [{ info: { id: "msg_child", role: "assistant", finish: "stop",
          time: { created: run.finishedAt - 1_000, completed: run.finishedAt } }, parts: [] }] : history,
          ...(reads.olderPageFails && { response: { headers: new Headers({ "x-next-cursor": "older" }) } }) }
      },
    } }),
    directory, ownerIdentity: async () => newOwner, hasPendingWake: () => false,
    queue: async (_sessionID, notice, shouldReply) => { queued.push({ notice, shouldReply }) },
  })
  /** Stores a notice in the parent the way a dispatch without a reply does. */
  const store = (notice: string, noReply = true) => history.push({ info: { id: `msg_${history.length}`, role: "user", time: { created: Date.now() } },
    parts: [{ ...runWakePromptPart(identifyRunWakePart(parent, notice), noReply), id: `prt_${history.length}` }] })
  return { recovery, queued, store, history, reads }
}

test("a recovered result whose child finished over a day ago is stored without a turn, a newer one still wakes the parent", async () => {
  const runs = [lostRun("old", 25 * HOUR), lostRun("recent", 23 * HOUR)]
  const { recovery, queued } = recoveryFor(runs)
  await recovery.recover(parent)
  recovery.close()

  const reply = Object.fromEntries(queued.map(({ notice, shouldReply }) => [terminalRunIDs(notice)[0] ?? "", shouldReply]))
  expect(reply).toEqual({ [runs[0]?.record.runId ?? ""]: false, [runs[1]?.record.runId ?? ""]: true })
})

test("a long run that has just finished still wakes the parent when its child cannot be read at first", async () => {
  const run = lostRun("recent", HOUR)
  const { recovery, queued, reads } = recoveryFor([run])
  reads.childFailures = 1
  await recovery.recover(parent)
  expect(queued).toEqual([])
  expect(recovery.listHolds().map(({ holdReason }) => holdReason)).toEqual(["child-history-unavailable"])

  await recovery.recover(parent)
  recovery.close()
  expect(queued).toEqual([{ notice: run.notification, shouldReply: true }])
  expect(recovery.listHolds()).toEqual([])
})

test("the result of a child that never can be read is stored without a turn after a few tries, and stays that way", async () => {
  const run = lostRun("unreadable", HOUR)
  const { recovery, queued, reads } = recoveryFor([run])
  reads.childFailures = 5
  for (let pass = 0; pass < 4; pass++) await recovery.recover(parent)
  expect(queued).toEqual([])

  await recovery.recover(parent)
  expect(queued).toEqual([{ notice: run.notification, shouldReply: false }])
  // The child is readable from here on; the result keeps the treatment it was given.
  await recovery.recover(parent)
  recovery.close()
  expect(queued.map(({ shouldReply }) => shouldReply)).toEqual([false, false])
})

test("an old result stored in the parent is settled without a reminder", async () => {
  const run = lostRun("old", 25 * HOUR)
  const { recovery, queued, store } = recoveryFor([run])
  store(run.notification)
  await recovery.recover(parent)
  recovery.close()

  expect(queued).toEqual([])
  expect(new TaskRunStore().list(parent)).toEqual([])
})

test("a result of this process that stayed unread in the parent for a day is settled like a recovered one", async () => {
  const run = lostRun("own", 25 * HOUR)
  const { runId, taskId, childSessionId, agent, description, startedAt } = run.record
  new TaskRunStore().remove(parent, runId)
  const { recovery, queued, store } = recoveryFor([run])
  const task = { id: taskId, runId, parentSessionId: parent, parentMessageId: "msg_parent", sessionId: childSessionId, agent, description,
    prompt: "Read", status: "completed" as const, startedAt: new Date(startedAt) }
  recovery.start(task, newOwner)
  recovery.terminal(task, { notification: run.notification, shouldReply: true })
  store(run.notification, false)
  await recovery.recover(parent)
  recovery.close()

  expect(queued).toEqual([])
  expect(new TaskRunStore().list(parent)).toEqual([])
})

test("three old results go in one by one, a fourth turns them into one list that settles all of them", async () => {
  const runs = ["a", "b", "c"].map((name) => lostRun(name, 30 * HOUR))
  const three = recoveryFor(runs)
  await three.recovery.recover(parent)
  three.recovery.close()
  expect(three.queued.map(({ notice }) => notice).sort()).toEqual(runs.map(({ notification }) => notification).sort())

  for (const { record } of runs) new TaskRunStore().write(record)
  runs.push(lostRun("d", 30 * HOUR))
  const four = recoveryFor(runs)
  await four.recovery.recover(parent)
  expect(four.queued).toHaveLength(1)
  const [list] = four.queued
  expect(list?.shouldReply).toBe(false)
  expect([...terminalRunIDs(list?.notice ?? "")].sort()).toEqual(runs.map(({ record }) => record.runId).sort())
  for (const { record, finishedAt } of runs) {
    for (const value of [record.agent, record.description, record.childSessionId ?? "", `task_id="${record.taskId}"`, new Date(finishedAt).toISOString()]) {
      expect(list?.notice).toContain(value)
    }
  }
  expect(list?.notice).not.toContain("Full text of")
  expect(new TaskRunStore().list(parent)).toHaveLength(4)

  four.store(list?.notice ?? "")
  await four.recovery.recover(parent)
  four.recovery.close()
  expect(four.queued).toHaveLength(1)
  expect(new TaskRunStore().list(parent)).toEqual([])
})

test.each([
  ["an archived parent", { time: { archived: 5 } }],
  ["a parent whose home is another machine", { metadata: { vibeterm: { lastExecution: { machineId: "machine-elsewhere" } } } }],
])("%s gets nothing and its records stay as they are", async (_name, info) => {
  const runs = [lostRun("old", 25 * HOUR), lostRun("recent", HOUR)]
  const { recovery, queued } = recoveryFor(runs, info)
  await recovery.recover(parent)
  recovery.close()

  expect(queued).toEqual([])
  for (const { record } of runs) expect(new TaskRunStore().read(parent, record.runId)).toEqual(record)
})

test("a parent at home here is served", async () => {
  const { recovery, queued } = recoveryFor([lostRun("recent", HOUR)], { metadata: { vibeterm: { lastExecution: { machineId: "machine-here" } } } })
  await recovery.recover(parent)
  recovery.close()
  expect(queued).toHaveLength(1)
})

test.each([
  ["over a day ago gets no reminder", 25 * HOUR, 0],
  ["an hour ago gets one", HOUR, 1],
])("a restored receipt for a notice sent %s", async (_name, sentAgo, reminders) => {
  jest.useFakeTimers()
  const realImmediate = setImmediate
  const { notification } = lostRun("receipt", sentAgo)
  const part = identifyRunWakePart(parent, notification)
  const history = [{ info: { id: "msg_r", role: "user", time: { created: Date.now() - sentAgo } }, parts: [{ ...runWakePromptPart(part, true), id: "prt_r" }] }]
  let prompts = 0
  const notifier = new ParentWakeNotifier(
    { client: { session: { status: async () => ({ data: {} }), messages: async () => ({ data: history, response: { headers: new Headers() } }),
      promptAsync: async () => { prompts++; return { data: {} } } } }, directory,
      enqueueNotificationForParent: async (_sessionID, operation) => { await operation() } },
    { pendingRetryMs: 1_000, acceptedMessageSkewMs: 100, toolCallDeferMaxMs: 5_000, failureRequeueWindowMs: 5_000, userMessageInProgressWindowMs: 0 })
  try {
    notifier.restoreReceipt(parent, { notice: notification, part, shouldReply: true, admitOnly: true, dispatchedAt: Date.now() - sentAgo })
    for (let elapsed = 0; elapsed < 20_000; elapsed += 250) {
      jest.advanceTimersByTime(250)
      for (let turn = 0; turn < 3; turn++) await new Promise<void>((resolve) => realImmediate(resolve))
    }
    expect(prompts).toBe(reminders)
    expect(notifier.hasRunReceipts(parent)).toBe(reminders > 0)
  } finally {
    notifier.shutdown()
  }
})

describe("an old result already stored in the parent", () => {
  const at = Date.now() - 20 * HOUR
  const reply = (id: string, parentID: string, info: Record<string, unknown>): Row =>
    ({ info: { id, role: "assistant", parentID, time: { created: at + 1_000, completed: at + 2_000 }, ...info }, parts: [{ id: `prt_${id}`, type: "text", text: "text" }] })
  /** A completed compaction as OpenCode stores it: the model gets nothing older than `tail`, or than the compaction itself. */
  const compaction = (tail?: string): Row[] => [
    { info: { id: "msg_compact", role: "user", time: { created: at + 3_000 } }, parts: [{ id: "prt_compact", type: "compaction", ...(tail && { tail_start_id: tail }) }] },
    reply("msg_summary", "msg_compact", { finish: "stop", summary: true, time: { created: at + 4_000, completed: at + 5_000 } }),
  ]
  const left = () => new TaskRunStore().list(parent).length

  function stored(parentInfo: Record<string, unknown> = {}) {
    const run = lostRun("old", 25 * HOUR)
    const subject = recoveryFor([run], parentInfo)
    subject.store(run.notification, false)
    return { run, ...subject }
  }

  test("is settled without a turn while the model still sees it, even if the reply to it failed", async () => {
    const { recovery, queued, history } = stored()
    history.push(reply("msg_failed", "msg_0", { error: { name: "APIError" } }))
    await recovery.recover(parent)
    recovery.close()
    expect([queued.length, left()]).toEqual([0, 0])
  })

  test("is listed once without a turn after a compaction cut it away unread, and not again on the next pass", async () => {
    const { run, recovery, queued, history, store } = stored()
    history.push(reply("msg_failed", "msg_0", { error: { name: "APIError" } }), ...compaction())
    await recovery.recover(parent)
    expect(queued.map(({ shouldReply }) => shouldReply)).toEqual([false])
    expect(terminalRunIDs(queued[0]?.notice ?? "")).toEqual([run.record.runId])
    expect(queued[0]?.notice).not.toBe(run.notification)
    expect(left()).toBe(1)

    store(queued[0]?.notice ?? "")
    await recovery.recover(parent)
    recovery.close()
    expect([queued.length, left()]).toEqual([1, 0])
  })

  test("is settled when a reply before the compaction shows it was read", async () => {
    const { recovery, queued, history } = stored()
    history.push(reply("msg_read", "msg_other", { finish: "tool-calls", time: { created: Date.now() + 1, completed: Date.now() + 2 } }), ...compaction())
    await recovery.recover(parent)
    recovery.close()
    expect([queued.length, left()]).toEqual([0, 0])
  })

  test("is settled when the compaction kept it in its tail", async () => {
    const { recovery, queued, history } = stored()
    history.push(...compaction("msg_0"))
    await recovery.recover(parent)
    recovery.close()
    expect([queued.length, left()]).toEqual([0, 0])
  })

  test("a failed compaction cuts nothing away", async () => {
    const { recovery, queued, history } = stored()
    const [request] = compaction()
    if (request) history.push(request, reply("msg_summary", "msg_compact", { summary: true, error: { name: "APIError" } }))
    await recovery.recover(parent)
    recovery.close()
    expect([queued.length, left()]).toEqual([0, 0])
  })

  test("is neither settled nor listed while the history cannot be read in full", async () => {
    const { recovery, queued, reads } = stored()
    reads.olderPageFails = true
    await recovery.recover(parent)
    recovery.close()
    expect([queued.length, left()]).toEqual([0, 1])
  })

  test("is neither settled nor listed while the parent has an undo that a new message would make final", async () => {
    const { recovery, queued } = stored({ revert: { messageID: "msg_0" } })
    await recovery.recover(parent)
    recovery.close()
    expect([queued.length, left()]).toEqual([0, 1])
  })
})

test("an old receipt without a run record is listed once when a compaction cut its notice away unread", async () => {
  jest.useFakeTimers()
  const realImmediate = setImmediate
  const { record, notification } = lostRun("receipt", 30 * HOUR)
  new TaskRunStore().remove(parent, record.runId)
  const part = identifyRunWakePart(parent, notification)
  const at = Date.now() - 30 * HOUR
  const history: Row[] = [
    { info: { id: "msg_r", role: "user", time: { created: at } }, parts: [{ ...runWakePromptPart(part, false), id: "prt_r" }] },
    { info: { id: "msg_c", role: "user", time: { created: at + 1 } }, parts: [{ id: "prt_c", type: "compaction" }] },
    { info: { id: "msg_s", role: "assistant", parentID: "msg_c", finish: "stop", summary: true, time: { created: at + 2, completed: at + 3 } }, parts: [{ id: "prt_s", type: "text", text: "Summary" }] },
  ]
  const bodies: { noReply?: boolean; parts: { type: "text"; text: string }[] }[] = []
  const notifier = new ParentWakeNotifier(
    { client: { session: { status: async () => ({ data: {} }), messages: async () => ({ data: history, response: { headers: new Headers() } }),
      promptAsync: async ({ body }) => {
        bodies.push(body)
        history.push({ info: { id: `msg_l${bodies.length}`, role: "user", time: { created: Date.now() } }, parts: body.parts.map((item, index) => ({ ...item, id: `prt_l${index}` })) })
        return { data: {} }
      } } }, directory, enqueueNotificationForParent: async (_sessionID, operation) => { await operation() } },
    { pendingRetryMs: 1_000, acceptedMessageSkewMs: 100, toolCallDeferMaxMs: 5_000, failureRequeueWindowMs: 5_000, userMessageInProgressWindowMs: 0 })
  try {
    notifier.restoreReceipt(parent, { notice: notification, part, shouldReply: true, dispatchedAt: at })
    for (let elapsed = 0; elapsed < 60_000; elapsed += 250) {
      jest.advanceTimersByTime(250)
      for (let turn = 0; turn < 3; turn++) await new Promise<void>((resolve) => realImmediate(resolve))
    }
    expect(bodies.map(({ noReply }) => noReply)).toEqual([true])
    expect(terminalRunIDs(bodies[0]?.parts[0]?.text.replace(/\n?<!--[^]*$/, "") ?? "")).toEqual([record.runId])
    expect(bodies[0]?.parts[0]?.text).toContain("ses_receipt")
    expect(notifier.hasRunReceipts(parent)).toBe(false)
  } finally {
    notifier.shutdown()
  }
})

test("a result stored and settled while the history was being read is not sent again", async () => {
  const run = lostRun("recent", HOUR)
  const queued: string[] = []
  let owed = true
  const recovery = new TaskRunRecovery({
    client: unsafeTestValue({ session: { status: async () => ({ data: {} }), get: async () => ({ data: { id: parent, time: {} } }),
      // The page is taken before the notice is stored; its receipt settles before the page is back.
      messages: async () => { owed = false; return { data: [] } } } }),
    directory, ownerIdentity: async () => newOwner, hasPendingWake: () => owed, owesRun: () => owed,
    queue: async (_sessionID, notice) => { queued.push(notice) },
  })
  await recovery.recover(parent)
  expect(queued).toEqual([])
  await recovery.recover(parent)
  recovery.close()
  expect(queued).toEqual([run.notification])
})

test("an old result already on its way does not make every retry read the history again", async () => {
  const realImmediate = setImmediate
  lostRun("old", 25 * HOUR)
  let reads = 0
  let owed = true
  const queued: boolean[] = []
  const recovery = new TaskRunRecovery({
    client: unsafeTestValue({ session: { status: async () => ({ data: {} }), get: async () => ({ data: { id: parent, time: {} } }),
      messages: async ({ path }: { path: { id: string } }) => { if (path.id === parent) reads++; return { data: [] } } } }),
    directory, ownerIdentity: async () => newOwner, hasPendingWake: () => owed, owesRun: () => owed, historyChanges: new ParentHistoryChanges(),
    queue: async (_sessionID, _notice, shouldReply) => { queued.push(shouldReply) },
  })
  const advance = async (ms: number) => {
    for (let elapsed = 0; elapsed < ms; elapsed += 250) {
      jest.advanceTimersByTime(250)
      for (let turn = 0; turn < 3; turn++) await new Promise<void>((resolve) => realImmediate(resolve))
    }
  }
  // The first pass claims the run, which asks the operating system about its owner; only its timers are simulated.
  jest.useFakeTimers()
  try {
    await recovery.recover(parent)
    await advance(60_000)
    expect(reads).toBe(2)
    expect(queued).toEqual([])
    owed = false
    await advance(6_000)
    expect(queued).toEqual([false])
  } finally {
    recovery.close()
  }
})
