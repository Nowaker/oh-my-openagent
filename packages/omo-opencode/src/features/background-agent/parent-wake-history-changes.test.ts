/// <reference types="bun-types" />
import { afterEach, describe, expect, jest, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { hostname, tmpdir } from "node:os"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { releaseAllPromptAsyncReservationsForTesting } from "../../hooks/shared/prompt-async-gate"
import { createBackgroundNotificationHook } from "../../hooks/background-notification/hook"
import { TaskRunStore, type TaskRunRecord } from "../running-jobs/task-run-store"
import { buildBackgroundTaskNotificationText } from "./background-task-notification-template"
import type { OpencodeClient } from "./opencode-client"
import { ParentHistoryChanges, UnchangedHistory } from "./parent-wake-history-changes"
import { ParentWakeNotifier } from "./parent-wake-notifier"
import { identifyRunWakePart, runWakePromptPart } from "./parent-wake-run-notice"
import type { ParentWakeSessionMessage } from "./parent-wake-session-message"
import { TaskRunRecovery } from "./task-run-recovery"
import type { BackgroundTask } from "./types"

const realImmediate = setImmediate
const drain = () => new Promise<void>((resolve) => realImmediate(resolve))
const MINUTE = 60_000
const PAGE = 512
const ROWS = 1_300
const NOTICE_AT = ROWS - 700
const owner = { id: randomUUID(), hostname: hostname(), port: 1 }

afterEach(() => {
  jest.useRealTimers()
  releaseAllPromptAsyncReservationsForTesting()
})

const advance = async (ms: number) => {
  for (let elapsed = 0; elapsed < ms; elapsed += 250) {
    jest.advanceTimersByTime(250)
    await drain()
    await drain()
  }
}

/** A parent that answered a result with tool calls only, so its receipt stays held, with 700 rows stored after it. */
function heldParent() {
  jest.useFakeTimers()
  const now = Date.now()
  const sessionID = `ses_${randomUUID()}`
  const runId = randomUUID()
  const task: BackgroundTask & { runId: string } = { id: `bg_${runId}`, runId, parentSessionId: sessionID, parentMessageId: "msg_parent",
    agent: "explore", description: "Read", prompt: "Read", status: "completed", startedAt: new Date(now - ROWS * 1_000) }
  const notice = buildBackgroundTaskNotificationText({ task, duration: "1s", statusText: "COMPLETED", allComplete: true, remainingCount: 0 })
  const part = identifyRunWakePart(sessionID, notice)
  const id = (index: number) => `msg_${String(index).padStart(6, "0")}`
  const history: ParentWakeSessionMessage[] = Array.from({ length: ROWS }, (_, index) => {
    const created = now - (ROWS - index) * 1_000
    return index % 2 === 0
      ? { info: { id: id(index), role: "user", time: { created } }, parts: [index === NOTICE_AT
        ? { ...runWakePromptPart(part, false), id: "prt_notice" } : { id: `prt_${index}`, type: "text", text: "go on" }] }
      : { info: { id: id(index), role: "assistant", parentID: id(index - 1), finish: index === NOTICE_AT + 1 ? "tool-calls" : "stop",
        time: { created, completed: created + 500 } }, parts: [{ id: `prt_${index}`, type: "text", text: "done" }] }
  })
  const pages = { count: 0 }
  const prompts: unknown[] = []
  const client = { session: {
    status: async () => ({ data: {} }),
    get: async () => ({ data: { id: sessionID, time: {} } }),
    messages: async ({ query }: { query: { limit?: number; before?: string } }) => {
      const limit = query.limit ?? PAGE
      const end = query.before === undefined ? history.length : history.findIndex((row) => row.info?.id === query.before)
      const start = Math.max(0, end - limit)
      if (limit === PAGE) pages.count++
      return { data: history.slice(start, end), response: { headers: new Headers(start > 0 ? { "x-next-cursor": history[start]?.info?.id ?? "" } : {}) } }
    },
    promptAsync: async (request: unknown) => { prompts.push(request); return { data: {} } },
  } }
  const changes = new ParentHistoryChanges()
  const notifier = new ParentWakeNotifier(
    { client, directory: tmpdir(), historyChanges: changes, enqueueNotificationForParent: async (_sessionID, operation) => { await operation() } },
    { pendingRetryMs: 1_000, acceptedMessageSkewMs: 100, toolCallDeferMaxMs: 5_000, failureRequeueWindowMs: 5_000,
      userMessageInProgressWindowMs: 0, parentSessionActivityInProgressWindowMs: 1_000 },
  )
  const restore = () => notifier.restoreReceipt(sessionID, { notice, part, shouldReply: true, dispatchedAt: now - (ROWS - NOTICE_AT) * 1_000 })
  const reasons = () => notifier.listUndeliveredWakes().map((wake) => wake.holdReason)
  const answer = () => history.push({ info: { id: "msg_answer", role: "assistant", parentID: id(NOTICE_AT), finish: "stop",
    time: { created: Date.now(), completed: Date.now() } }, parts: [{ id: "prt_answer", type: "text", text: "Handled" }] })
  return { sessionID, task, notice, history, pages, prompts, client, changes, notifier, restore, reasons, answer }
}

describe("receipt checks on a parent whose history has not changed", () => {
  // The fallback read comes after 5 to 10 minutes, drawn at random: 1 is the earliest, 0 the latest.
  test.each([0, 1])("#given a held receipt and a fallback draw of %d #when ten minutes pass without a change #then the history is read three times at most, and the receipt stays owed", async (draw) => {
    const random = spyOn(Math, "random").mockReturnValue(draw)
    const parent = heldParent()
    try {
      parent.restore()
      await advance(10 * MINUTE)

      // Two pages a read, back to the sending: the one that finds the hold, the one that confirms it, and an early fallback. Without the check: 44.
      expect(parent.pages.count).toBe(draw === 1 ? 6 : 4)
      expect(parent.reasons()).toEqual(["admitted-awaiting-consumption"])
    } finally {
      random.mockRestore()
      parent.notifier.shutdown()
    }
  }, 60_000)

  test("#given a held receipt #when the parent's turn ends with the answer #then the next check reads it and settles", async () => {
    const parent = heldParent()
    try {
      parent.restore()
      await advance(3 * MINUTE)
      parent.answer()
      parent.changes.record({ type: "session.idle", properties: { sessionID: parent.sessionID } })
      await advance(31_000)

      expect(parent.reasons()).toEqual([])
    } finally {
      parent.notifier.shutdown()
    }
  }, 60_000)

  test.each(["edited", "removed"] as const)("#given a held receipt on an older page #when its row is %s #then the next check sees it", async (change) => {
    const parent = heldParent()
    try {
      parent.restore()
      await advance(3 * MINUTE)
      expect(parent.reasons()).toEqual(["admitted-awaiting-consumption"])
      const properties = { sessionID: parent.sessionID, messageID: parent.history[NOTICE_AT]?.info?.id }
      if (change === "removed") {
        parent.history.splice(NOTICE_AT, 1)
        parent.changes.record({ type: "message.removed", properties })
      } else {
        parent.history[NOTICE_AT] = { ...parent.history[NOTICE_AT], parts: [{ id: "prt_notice", type: "text", text: "something else" }] }
        parent.changes.record({ type: "message.part.updated", properties: { sessionID: parent.sessionID, part: properties } })
      }
      await advance(31_000)

      expect(parent.reasons()).toEqual(["admission-unconfirmed"])
    } finally {
      parent.notifier.shutdown()
    }
  }, 60_000)

  test("#given a held receipt #when another process stores the answer and no event arrives #then it still settles within about ten minutes", async () => {
    const parent = heldParent()
    try {
      parent.restore()
      await advance(MINUTE)
      parent.answer()
      await advance(10 * MINUTE + 30_000)

      expect(parent.reasons()).toEqual([])
    } finally {
      parent.notifier.shutdown()
    }
  }, 60_000)

  test("#given a held receipt and an unchanged history #when a new result arrives #then it is sent as fast as without the held one", async () => {
    const parent = heldParent()
    try {
      parent.restore()
      await advance(4 * MINUTE)
      const fresh = buildBackgroundTaskNotificationText({ task: { ...parent.task, runId: randomUUID() }, duration: "1s",
        statusText: "COMPLETED", allComplete: true, remainingCount: 0 })
      parent.notifier.queuePendingParentWake(parent.sessionID, fresh, {}, true, 100)
      await advance(1_500)

      expect(parent.prompts).toHaveLength(1)
    } finally {
      parent.notifier.shutdown()
    }
  }, 60_000)
})

describe("the retry of a pending wake on a parent whose history has not changed", () => {
  const queueHeld = async (parent: ReturnType<typeof heldParent>) => {
    parent.notifier.queuePendingParentWake(parent.sessionID, parent.notice, {}, true, 100)
    await advance(3 * MINUTE)
    expect(parent.reasons()).toEqual(["admitted-awaiting-consumption"])
    expect(parent.prompts).toEqual([])
  }

  test("#given a held pending wake #when ten minutes pass without a change #then the history is read three times at most, and the wake stays owed", async () => {
    const random = spyOn(Math, "random").mockReturnValue(1)
    const parent = heldParent()
    try {
      parent.notifier.queuePendingParentWake(parent.sessionID, parent.notice, {}, true, 100)
      await advance(10 * MINUTE)

      expect(parent.pages.count).toBeGreaterThanOrEqual(3)
      expect(parent.pages.count).toBeLessThanOrEqual(9)
      expect(parent.reasons()).toEqual(["admitted-awaiting-consumption"])
      expect(parent.prompts).toEqual([])
    } finally {
      random.mockRestore()
      parent.notifier.shutdown()
    }
  }, 60_000)

  test("#given a held pending wake #when the answer is stored and its events are missed #then the retry still settles it within 30 s", async () => {
    const parent = heldParent()
    try {
      await queueHeld(parent)
      parent.answer()
      await advance(32_000)

      expect(parent.notifier.getPendingParentWakes().has(parent.sessionID)).toBe(false)
      expect(parent.prompts).toEqual([])
    } finally {
      parent.notifier.shutdown()
    }
  }, 60_000)

  test("#given a held pending wake #when its stored notice on an older page is removed #then the retry sends it again within 30 s", async () => {
    const parent = heldParent()
    try {
      await queueHeld(parent)
      const [removed] = parent.history.splice(NOTICE_AT, 1)
      parent.changes.record({ type: "message.removed", properties: { sessionID: parent.sessionID, messageID: removed?.info?.id } })
      await advance(32_000)

      expect(parent.prompts).toHaveLength(1)
    } finally {
      parent.notifier.shutdown()
    }
  }, 60_000)
})

describe("run recovery on a parent whose history has not changed", () => {
  function recoveryFor(parent: ReturnType<typeof heldParent>, over: Partial<TaskRunRecord> = {}) {
    const state = { pendingWake: true }
    const queued: string[] = []
    const recovery = new TaskRunRecovery({
      client: unsafeTestValue<OpencodeClient>(parent.client), directory: tmpdir(), ownerIdentity: async () => ({ owner }),
      queue: async (_sessionID, notice) => { queued.push(notice) },
      hasPendingWake: () => state.pendingWake, historyChanges: parent.changes,
    })
    // A run whose owner died, claimed by this process: the kind that keeps a hold and is checked for as long as it lives.
    new TaskRunStore().write({ version: 1, runId: parent.task.runId, taskId: parent.task.id, parentSessionId: parent.sessionID,
      directory: tmpdir(), description: "Read", agent: "explore", startedAt: parent.task.startedAt?.getTime() ?? 0,
      owner: { ...owner, id: randomUUID() }, ownerProcess: { pid: 2 ** 30, start: "gone" }, terminal: { notification: parent.notice, shouldReply: true }, ...over })
    const end = () => { recovery.close(); parent.notifier.shutdown(); new TaskRunStore().remove(parent.sessionID, parent.task.runId) }
    return { recovery, state, queued, end }
  }

  test("#given a held run #when ten minutes pass without a change #then the history is read three times at most, not every 5 s", async () => {
    const random = spyOn(Math, "random").mockReturnValue(1)
    const parent = heldParent()
    const { recovery, end } = recoveryFor(parent)
    try {
      await recovery.recover(parent.sessionID)
      expect(recovery.listHolds()).toHaveLength(1)
      await advance(10 * MINUTE)

      // Without the check: 33 passes of three pages.
      expect(parent.pages.count).toBe(9)
      expect(recovery.listHolds()).toHaveLength(1)
    } finally {
      random.mockRestore()
      end()
    }
  }, 60_000)

  test("#given a held run found at owner start #when its startup retries run without a change #then they read twice, and a pass by parent activity still reads", async () => {
    const random = spyOn(Math, "random").mockReturnValue(1)
    const parent = heldParent()
    const { recovery, end } = recoveryFor(parent, { adoptAtStart: true })
    try {
      await recovery.startup(parent.sessionID)
      expect(recovery.listHolds()).toHaveLength(1)
      await advance(2 * MINUTE + 10_000)
      expect(parent.pages.count).toBe(6)

      await recovery.recover(parent.sessionID)
      expect(parent.pages.count).toBe(9)
      expect(recovery.listHolds()).toHaveLength(1)
    } finally {
      random.mockRestore()
      end()
    }
  }, 60_000)

  test("#given a start pass that the session's claim meets #when the parent answers after the start retries ran out #then the held run still settles", async () => {
    const parent = heldParent()
    const { recovery, end } = recoveryFor(parent, { adoptAtStart: true })
    try {
      // The manager and the ledger each start one 5 s after the process does, the start pass first.
      await Promise.all([recovery.startup(parent.sessionID), recovery.recover(parent.sessionID)])
      await advance(3 * MINUTE)
      expect(recovery.listHolds()).toHaveLength(1)

      parent.answer()
      parent.changes.record({ type: "session.idle", properties: { sessionID: parent.sessionID } })
      await advance(MINUTE + 5_000)
      expect(recovery.listHolds()).toEqual([])
      expect(new TaskRunStore().read(parent.sessionID, parent.task.runId)).toBeUndefined()
    } finally {
      end()
    }
  }, 60_000)

  test("#given a held run #when the parent's turn ends with the answer #then the next pass settles it", async () => {
    const parent = heldParent()
    const { recovery, end } = recoveryFor(parent)
    try {
      await recovery.recover(parent.sessionID)
      await advance(MINUTE)
      parent.answer()
      parent.changes.record({ type: "session.idle", properties: { sessionID: parent.sessionID } })
      await advance(6_000)

      expect(recovery.listHolds()).toEqual([])
      expect(new TaskRunStore().read(parent.sessionID, parent.task.runId)).toBeUndefined()
    } finally {
      end()
    }
  }, 60_000)

  test("#given a result kept back by another pending wake #when that wake is gone #then the next pass queues it without waiting for a change", async () => {
    const parent = heldParent()
    parent.history[NOTICE_AT] = { ...parent.history[NOTICE_AT], parts: [{ id: "prt_notice", type: "text", text: "go on" }] }
    const { recovery, state, queued, end } = recoveryFor(parent)
    try {
      await recovery.recover(parent.sessionID)
      await advance(MINUTE)
      expect(queued).toEqual([])
      state.pendingWake = false
      await advance(6_000)

      expect(queued[0]).toBe(parent.notice)
    } finally {
      end()
    }
  }, 60_000)
})

describe("what counts as a change of the parent's history", () => {
  const sessionID = "ses_parent"
  const assistant = (id: string, info: Record<string, unknown>) =>
    ({ type: "message.updated", properties: { sessionID, info: { id, role: "assistant", ...info } } })
  const partOf = (messageID: string) => ({ type: "message.part.updated", properties: { sessionID, part: { id: "prt", messageID } } })
  // Through the hook, which drops the event types the manager does not ask for.
  const counted = async (...events: { type: string; properties?: Record<string, unknown> }[]) => {
    const changes = new ParentHistoryChanges()
    changes.watch(sessionID)
    const hook = createBackgroundNotificationHook(unsafeTestValue({ handleEvent: (event: (typeof events)[number]) => changes.record(event) }))
    for (const event of events) await hook.event({ event })
    return changes.revision(sessionID)
  }
  const step = [assistant("msg_1", { time: { created: 1 } }), partOf("msg_1")]

  test("the steps of a running turn do not count", async () => {
    expect(await counted(...step, assistant("msg_1", { finish: "tool-calls", time: { created: 1, completed: 2 } }), partOf("msg_1"),
      { type: "message.part.delta", properties: { sessionID, messageID: "msg_1" } })).toBe(0)
  })

  test.each([
    ["a user message", { type: "message.updated", properties: { sessionID, info: { id: "msg_2", role: "user" } } }],
    ["the turn's last step", assistant("msg_1", { finish: "stop", time: { created: 1, completed: 2 } })],
    ["a failed step", assistant("msg_1", { finish: "tool-calls", error: { name: "APIError" }, time: { created: 1, completed: 2 } })],
    ["an edited older reply", assistant("msg_0", { finish: "tool-calls", time: { created: 0, completed: 1 } })],
    ["an edited older part", partOf("msg_0")],
    ["a removed part", { type: "message.part.removed", properties: { sessionID, messageID: "msg_0", partID: "prt" } }],
    ["the end of the turn", { type: "session.idle", properties: { sessionID } }],
  ])("%s counts", async (_name, event) => {
    expect(await counted(...step, event)).toBe(1)
  })

  test("an undo and taking it back count, other updates of the session do not", async () => {
    const update = (info: Record<string, unknown>) => ({ type: "session.updated", properties: { sessionID, info: { id: sessionID, ...info } } })
    const undone = update({ revert: { messageID: "msg_1", diff: "..." } })
    // Whether an undo was pending when the watch began is not known, so the first update counts.
    expect(await counted(update({}))).toBe(1)
    expect(await counted(update({}), update({ title: "New title" }), update({ time: { updated: 2 } }))).toBe(1)
    expect(await counted(update({}), undone, undone)).toBe(2)
    expect(await counted(update({}), undone, update({ revert: { messageID: "msg_0" } }), update({ revert: null }))).toBe(4)
  })

  test("a change during a read counts as a later one, and processes started together read again at different times", () => {
    jest.useFakeTimers()
    const changes = new ParentHistoryChanges()
    const [early, late] = [new UnchangedHistory(changes, () => 1), new UnchangedHistory(changes, () => 0)]
    const revision = early.beforeRead(sessionID)
    changes.record({ type: "session.idle", properties: { sessionID } })
    early.checked(sessionID, revision, "")
    expect(early.isUnchanged(sessionID, "")).toBe(false)

    for (const check of [early, late]) check.checked(sessionID, check.beforeRead(sessionID), "")
    jest.advanceTimersByTime(5 * MINUTE)
    expect([early, late].map((check) => check.isUnchanged(sessionID, ""))).toEqual([false, true])
    jest.advanceTimersByTime(5 * MINUTE)
    expect(late.isUnchanged(sessionID, "")).toBe(false)
  })
})
