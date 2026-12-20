/// <reference types="bun-types" />
import { afterEach, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { releaseAllPromptAsyncReservationsForTesting } from "../../hooks/shared/prompt-async-gate"
import { TaskRunStore } from "../running-jobs/task-run-store"
import { buildBackgroundTaskNotificationText } from "./background-task-notification-template"
import { childPausedNotice } from "./child-pause"
import type { OpencodeClient } from "./opencode-client"
import { ParentWakeNotifier } from "./parent-wake-notifier"
import { identifyRunWakePart, runWakePromptPart } from "./parent-wake-run-notice"
import type { ParentWakeSessionMessage } from "./parent-wake-session-message"
import { TaskRunRecovery } from "./task-run-recovery"
import type { BackgroundTask } from "./types"

type NotifierClient = ConstructorParameters<typeof ParentWakeNotifier>[0]["client"]

const PAGE = 512
const ROWS = 15_000
const BASE = 1_700_000_000_000
const owner = { id: randomUUID(), hostname: "127.0.0.1", port: 1 }

afterEach(() => {
  releaseAllPromptAsyncReservationsForTesting()
})

/** A long parent: one row per second, paged newest first the way OpenCode serves `GET /session/:id/message`. */
function largeParent(rows: number) {
  const history: ParentWakeSessionMessage[] = Array.from({ length: rows }, (_, index) => {
    const id = `msg_${String(index).padStart(6, "0")}`
    const created = BASE + index * 1_000
    return index % 2 === 0
      ? { info: { id, role: "user", time: { created } }, parts: [{ id: `prt_${index}`, type: "text", text: "go on" }] }
      : { info: { id, role: "assistant", parentID: `msg_${String(index - 1).padStart(6, "0")}`, finish: "stop",
        time: { created, completed: created + 500 } }, parts: [{ id: `prt_${index}`, type: "text", text: "done" }] }
  })
  const scans: Array<string | undefined> = []
  const messages = async ({ query }: { query: { limit?: number; before?: string } }) => {
    const limit = query.limit ?? PAGE
    const end = query.before === undefined ? history.length : history.findIndex((row) => row.info?.id === query.before)
    const start = Math.max(0, end - limit)
    if (limit === PAGE) scans.push(query.before)
    const headers = new Headers(start > 0 ? { "x-next-cursor": history[start]?.info?.id ?? "" } : {})
    return { data: history.slice(start, end), response: { headers } }
  }
  return { history, scans, messages, timeOf: (index: number) => BASE + index * 1_000 }
}

function runTask(parentSessionId: string): BackgroundTask & { runId: string } {
  const runId = randomUUID()
  return { id: `bg_${runId}`, runId, parentSessionId, parentMessageId: "msg_parent", agent: "explore",
    description: "Read", prompt: "Read", status: "completed" }
}

function noticeFor(task: BackgroundTask): string {
  return buildBackgroundTaskNotificationText({ task, duration: "1s", statusText: "COMPLETED", allComplete: true, remainingCount: 0 })
}

function writeRun(store: TaskRunStore, task: BackgroundTask & { runId: string }, startedAt: number): void {
  store.write({ version: 1, runId: task.runId, taskId: task.id, parentSessionId: task.parentSessionId,
    directory: tmpdir(), description: task.description, agent: task.agent, startedAt, owner })
}

describe("parent wake history reads on a long parent", () => {
  test("#given a run that started near the end of 15k rows #when its notice is flushed #then the scan stops at the run's start", async () => {
    const store = new TaskRunStore()
    const parent = `ses_${randomUUID()}`
    const fixture = largeParent(ROWS)
    const task = runTask(parent)
    writeRun(store, task, fixture.timeOf(ROWS - 100))
    let submissions = 0
    const client: NotifierClient = { session: {
      messages: fixture.messages,
      status: async () => ({ data: {} }),
      promptAsync: async () => { submissions++; return { data: {} } },
    } }
    const notifier = new ParentWakeNotifier(
      { client, directory: tmpdir(), enqueueNotificationForParent: async (_sessionID, operation) => { await operation() } },
      { pendingRetryMs: 1_000, acceptedMessageSkewMs: 100, toolCallDeferMaxMs: 5_000, failureRequeueWindowMs: 60_000,
        userMessageInProgressWindowMs: 0, parentSessionActivityInProgressWindowMs: 1_000 },
    )
    try {
      notifier.queuePendingParentWake(parent, noticeFor(task), {}, true, 60_000)
      await notifier.flushPendingParentWake(parent)

      expect(submissions).toBe(1)
      expect(fixture.scans).toEqual([undefined])
    } finally {
      notifier.shutdown()
      store.remove(parent, task.runId)
    }
  })

  test.each([
    { change: "kept", expected: 0 },
    { change: "removed", expected: 1 },
  ])("#given a consumed receipt on an older page #when it is $change before the next flush #then $expected notices are submitted", async ({ change, expected }) => {
    const store = new TaskRunStore()
    const parent = `ses_${randomUUID()}`
    const fixture = largeParent(ROWS)
    const task = runTask(parent)
    const storedAt = ROWS - 700
    writeRun(store, task, fixture.timeOf(storedAt - 10))
    const receipt = runWakePromptPart(identifyRunWakePart(parent, noticeFor(task)), false)
    const row = fixture.history[storedAt]
    if (!row?.info) throw new Error("fixture row missing")
    fixture.history[storedAt] = { info: row.info, parts: [{ ...receipt, id: "prt_receipt" }] }
    const originalRun = store.read(parent, task.runId)
    const submissions: Parameters<NonNullable<NotifierClient["session"]["promptAsync"]>>[0][] = []
    const client: NotifierClient = { session: {
      messages: fixture.messages,
      status: async () => ({ data: {} }),
      promptAsync: async (request) => { submissions.push(request); return { data: {} } },
    } }
    const notifier = new ParentWakeNotifier(
      { client, directory: tmpdir(), enqueueNotificationForParent: async (_sessionID, operation) => { await operation() } },
      { pendingRetryMs: 1_000, acceptedMessageSkewMs: 100, toolCallDeferMaxMs: 5_000, failureRequeueWindowMs: 60_000,
        userMessageInProgressWindowMs: 0, parentSessionActivityInProgressWindowMs: 1_000 },
    )
    try {
      notifier.queuePendingParentWake(parent, noticeFor(task), {}, true, 60_000)
      await notifier.flushPendingParentWake(parent)

      expect(submissions).toHaveLength(0)
      expect(fixture.scans.length).toBe(2)
      expect(notifier.getPendingParentWakes().has(parent)).toBe(false)
      expect(store.read(parent, task.runId)).toEqual(originalRun)

      if (change === "removed") fixture.history[storedAt] = row
      notifier.queuePendingParentWake(parent, noticeFor(task), {}, true, 60_000)
      expect(notifier.getPendingParentWakes().has(parent)).toBe(true)
      await notifier.flushPendingParentWake(parent)

      expect(submissions.map(({ path, body }) => ({ path, noReply: body.noReply, parts: body.parts })))
        .toEqual(expected === 0 ? [] : [{ path: { id: parent }, noReply: false, parts: [receipt] }])
    } finally {
      notifier.shutdown()
      store.remove(parent, task.runId)
    }
  })

  test("#given a run notice for a busy parent #when the flush defers it #then no history is paged", async () => {
    const store = new TaskRunStore()
    const parent = `ses_${randomUUID()}`
    const fixture = largeParent(ROWS)
    const task = runTask(parent)
    writeRun(store, task, fixture.timeOf(ROWS - 100))
    let submissions = 0
    const client: NotifierClient = { session: {
      messages: fixture.messages,
      status: async () => ({ data: { [parent]: { type: "busy" } } }),
      promptAsync: async () => { submissions++; return { data: {} } },
    } }
    const notifier = new ParentWakeNotifier(
      { client, directory: tmpdir(), enqueueNotificationForParent: async (_sessionID, operation) => { await operation() } },
      { pendingRetryMs: 1_000, acceptedMessageSkewMs: 100, toolCallDeferMaxMs: 5_000, failureRequeueWindowMs: 60_000,
        userMessageInProgressWindowMs: 0, parentSessionActivityInProgressWindowMs: 1_000 },
    )
    try {
      notifier.queuePendingParentWake(parent, noticeFor(task), {}, true, 60_000)
      await notifier.flushPendingParentWake(parent)
      await notifier.flushPendingParentWake(parent)

      expect(submissions).toBe(0)
      expect(notifier.getPendingParentWakes().has(parent)).toBe(true)
      expect(fixture.scans).toEqual([])
    } finally {
      notifier.shutdown()
      store.remove(parent, task.runId)
    }
  })

  test("#given a terminal run on a long parent #when recovery reconciles it #then it reads only the pages since the run started", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = largeParent(ROWS)
    const task = { ...runTask(parent), startedAt: new Date(fixture.timeOf(ROWS - 200)) }
    const recovery = new TaskRunRecovery({
      client: unsafeTestValue<OpencodeClient>({ session: { messages: fixture.messages } }),
      directory: tmpdir(),
      ownerIdentity: async () => ({ owner }),
      queue: async () => undefined,
      hasPendingWake: () => false,
    })
    try {
      recovery.start(task, { owner })
      recovery.terminal(task, { notification: noticeFor(task), shouldReply: true })
      await recovery.recover(parent)

      expect(fixture.scans).toEqual([undefined])
    } finally {
      recovery.close()
      new TaskRunStore().remove(parent, task.runId)
    }
  })

  function pausedNotice(task: BackgroundTask, at: number): string {
    return childPausedNotice(task, { at, state: "paused", park: true, by: "Meridian, which has no account that can serve its model" })
  }

  function notifierFor(fixture: ReturnType<typeof largeParent>, submissions: Parameters<NonNullable<NotifierClient["session"]["promptAsync"]>>[0][]) {
    const client: NotifierClient = { session: {
      messages: fixture.messages,
      status: async () => ({ data: {} }),
      promptAsync: async (request) => { submissions.push(request); return { data: {} } },
    } }
    return new ParentWakeNotifier(
      { client, directory: tmpdir(), enqueueNotificationForParent: async (_sessionID, operation) => { await operation() } },
      { pendingRetryMs: 1_000, acceptedMessageSkewMs: 100, toolCallDeferMaxMs: 5_000, failureRequeueWindowMs: 60_000,
        userMessageInProgressWindowMs: 0, parentSessionActivityInProgressWindowMs: 1_000 },
    )
  }

  test.each(["paused child", "untimed session"])("#given a consumed %s notice on an older page #when the identical notice is queued again with a fresh run #then no second copy is submitted", async (kind) => {
    const store = new TaskRunStore()
    const parent = `ses_${randomUUID()}`
    const fixture = largeParent(ROWS)
    const child = runTask(parent)
    const fresh = runTask(parent)
    const storedAt = ROWS - 700
    writeRun(store, fresh, fixture.timeOf(ROWS - 100))
    const notice = kind === "paused child"
      ? pausedNotice(child, fixture.timeOf(storedAt - 10))
      : "<system-reminder>\n[BACKGROUND TASK LOST]\nA background job was lost before it finished.\n</system-reminder>"
    const receipt = runWakePromptPart(identifyRunWakePart(parent, notice), false)
    const row = fixture.history[storedAt]
    if (!row?.info) throw new Error("fixture row missing")
    fixture.history[storedAt] = { info: row.info, parts: [{ ...receipt, id: "prt_receipt" }] }
    const submissions: Parameters<NonNullable<NotifierClient["session"]["promptAsync"]>>[0][] = []
    const notifier = notifierFor(fixture, submissions)
    try {
      notifier.queuePendingParentWake(parent, noticeFor(fresh), {}, true, 60_000)
      notifier.queuePendingParentWake(parent, notice, {}, true, 60_000)
      await notifier.flushPendingParentWake(parent)

      const texts = submissions.flatMap(({ body }) => body.parts.map((part) => (part as { text?: string }).text ?? ""))
      expect(texts.some((text) => text.includes(receipt.text))).toBe(false)
      expect(texts.some((text) => text.includes(noticeFor(fresh)))).toBe(true)
    } finally {
      notifier.shutdown()
      store.remove(parent, fresh.runId)
    }
  })

  test("#given a wake with a run notice and a timed notice naming no run #when it is flushed and its receipts are checked #then both reads stop at the earlier of the two times", async () => {
    const store = new TaskRunStore()
    const parent = `ses_${randomUUID()}`
    const fixture = largeParent(ROWS)
    const task = runTask(parent)
    writeRun(store, task, fixture.timeOf(ROWS - 100))
    const submissions: Parameters<NonNullable<NotifierClient["session"]["promptAsync"]>>[0][] = []
    const notifier = notifierFor(fixture, submissions)
    try {
      notifier.queuePendingParentWake(parent, noticeFor(task), {}, true, 60_000)
      notifier.queuePendingParentWake(parent, pausedNotice(runTask(parent), fixture.timeOf(ROWS - 50)), {}, true, 60_000)
      await notifier.flushPendingParentWake(parent)

      expect(submissions).toHaveLength(1)
      expect(notifier.getPendingParentWakes().has(parent)).toBe(false)
      expect(fixture.scans).toEqual([undefined])

      fixture.scans.length = 0
      await notifier.flushPendingParentWake(parent)

      expect(fixture.scans).toEqual([undefined])
    } finally {
      notifier.shutdown()
      store.remove(parent, task.runId)
    }
  })
})
