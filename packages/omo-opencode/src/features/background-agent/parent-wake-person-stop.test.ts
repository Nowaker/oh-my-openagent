import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { releaseAllPromptAsyncReservationsForTesting } from "../../hooks/shared/prompt-async-gate"
import { forgetPersonStop, notePersonStop } from "../../hooks/shared/last-turn-messages"
import { pollSyncSession } from "../../tools/delegate-task/sync-session-poller"
import { __resetTimingConfig, __setTimingConfig } from "../../tools/delegate-task/timing"
import { createRunningJobsLedger } from "../running-jobs/wiring"
import { buildBackgroundTaskNotificationText } from "./background-task-notification-template"
import { childResumedNotice } from "./child-pause"
import { ParentWakeNotifier } from "./parent-wake-notifier"

const PARENT = "ses_parent"
const noticeOf = (id: string, runId: string) => buildBackgroundTaskNotificationText({
  task: { id, runId, description: "Read", status: "completed" }, duration: "1s", statusText: "COMPLETED", allComplete: true, remainingCount: 0 })
const RESULT = noticeOf("bg_1", "6fef89d4-8bb2-4e7e-81d8-4217d7d3ee33")
const SECOND = noticeOf("bg_2", "0c7d2b1e-3c55-4a8f-9d55-0b1f4ee2a9a1")
/** They name no run, so nothing but their text tells that they are stored. */
const WITHOUT_RUN = [
  ["a notice without a run", childResumedNotice(unsafeTestValue<Parameters<typeof childResumedNotice>[0]>({ id: "bg_3", sessionId: "ses_3", description: "Read" }), Date.parse("2027-01-01T12:00:00Z"))],
  ["a notice without a run, in the old form", "<system-reminder>\n[BACKGROUND TASK PAUSED]\n**ID:** `bg_3`\n</system-reminder>"],
] as const
const NOTICES = [["a result", RESULT], ...WITHOUT_RUN] as const

type Info = { readonly id: string; readonly role: string; readonly time: { readonly created: number; readonly completed?: number }; readonly [key: string]: unknown }
type Row = { readonly info: Info; readonly parts: readonly Record<string, unknown>[] }
type Body = { readonly noReply?: boolean; readonly parts: readonly Record<string, unknown>[] }

/** What a person's Stop leaves: between two steps, in the abort of a step from the terminal, and through the API. */
const PERSON_STOPS: readonly (readonly [string, Record<string, unknown>])[] = [
  ["between two steps", { finish: "tool-calls", ended: "cancel" }],
  ["in a step, from the terminal", { error: { name: "MessageAbortedError", data: { cause: "cancel", requester: "tui" } } }],
  ["in a step, through the API", { error: { name: "MessageAbortedError", data: { cause: "cancel", requester: "api", endsTurn: true } } }],
]
const PERSON_STOP = { error: { name: "MessageAbortedError", data: { cause: "cancel", requester: "tui" } } }
const PROGRAM_STOP = { error: { name: "MessageAbortedError", data: { cause: "cancel", requester: "api" } } }

const notifiers: ParentWakeNotifier[] = []
afterEach(() => {
  for (const notifier of notifiers.splice(0)) notifier.shutdown()
  releaseAllPromptAsyncReservationsForTesting()
  setSystemTime()
  forgetPersonStop(PARENT)
})

/** A parent whose engine stores every prompt and runs none; the test writes the turns. */
function parentAtRest() {
  let at = Date.now() - 60_000
  let busy = false
  const rows: Row[] = []
  const sent: Body[] = []
  const hooks: { beforeLastCheck?: () => void } = {}
  const user = (text: string) => rows.push({ info: { id: `msg_${rows.length}`, role: "user", time: { created: at += 10 } }, parts: [{ id: `prt_${rows.length}`, type: "text", text }] })
  const step = (info: Record<string, unknown>, parts: Row["parts"] = []) =>
    rows.push({ info: { id: `msg_${rows.length}`, role: "assistant", parentID: rows.findLast(({ info }) => info.role === "user")?.info.id, time: { created: at += 10, completed: at += 10 }, ...info }, parts })
  const answer = () => step({ finish: "stop" }, [{ type: "text", text: "Done" }])
  user("start work")
  answer()
  const notifier = new ParentWakeNotifier({
    client: unsafeTestValue<ConstructorParameters<typeof ParentWakeNotifier>[0]["client"]>({ session: {
      status: async () => ({ data: busy ? { [PARENT]: { type: "busy" } } : {} }),
      messages: async ({ query }: { query: { limit?: number } }) => {
        // Only the question asked right before a prompt goes out reads 20 rows.
        if (query.limit === 20) hooks.beforeLastCheck?.()
        return { data: structuredClone(rows) }
      },
      promptAsync: async ({ body }: { body: Body }) => {
        sent.push(body)
        rows.push({ info: { id: `msg_${rows.length}`, role: "user", time: { created: at = Date.now() } }, parts: body.parts.map((part, index) => ({ id: `prt_${rows.length}_${index}`, ...part })) })
        return { data: {} }
      },
    } }),
    directory: "/tmp/test-omo",
    enqueueNotificationForParent: async (_sessionID, operation) => { await operation() },
  }, { pendingRetryMs: 60_000, acceptedMessageSkewMs: 5_000, toolCallDeferMaxMs: 5_000, failureRequeueWindowMs: 60_000, userMessageInProgressWindowMs: 2_000,
    parentSessionActivityInProgressWindowMs: 5_000, busyParentWakeDelayMs: 0 })
  notifiers.push(notifier)
  const flush = async () => {
    releaseAllPromptAsyncReservationsForTesting()
    await notifier.flushPendingParentWake(PARENT)
  }
  const queue = (notice: string, shouldReply = true) => notifier.queuePendingParentWake(PARENT, notice, {}, shouldReply)
  const deliver = (notice: string) => { queue(notice); return flush() }
  return { rows, sent, hooks, step, notifier, flush, queue, deliver,
    /** A person stops a turn at a step, and storing that step counts as the parent's activity, as in the manager. */
    personStops(end: Record<string, unknown>, agoMs: number) {
      user("go on")
      const completed = Date.now() - agoMs
      step({ time: { created: completed - 10, completed }, ...end }, [{ type: "tool", state: { status: "completed" } }])
      notifier.recordParentSessionActivity(PARENT)
    },
    /** The engine marks a Stop between two steps on the last one, which ended before it. */
    markStopped() {
      const index = rows.findLastIndex(({ info }) => info.role === "assistant")
      const row = rows[index]
      if (!row) return
      rows[index] = { ...row, info: { ...row.info, ended: "cancel" } }
      notePersonStop(PARENT, { ...row.info, ended: "cancel" })
    },
    /** Whether each prompt so far started a turn. */
    started: () => sent.map(({ noReply }) => noReply !== true),
    /** A notice that reaches a running turn is stored in it; the turn then ends as `end` says, before it read the notice. */
    async storeInTurn(notice: string, end: Record<string, unknown>) {
      user("go on")
      step({ finish: "tool-calls", time: { created: at += 10 } }, [{ type: "tool", state: { status: "running" } }])
      busy = true
      await deliver(notice)
      busy = false
      const running = rows.findLastIndex(({ info }) => info.role === "assistant")
      const row = rows[running]
      if (row) rows[running] = { info: { ...row.info, time: { ...row.info.time, completed: Date.now() }, ...end }, parts: [{ type: "tool", state: { status: "completed" } }] }
    },
    /** A person writes long after the notices were stored, and the model answers. */
    answerLater() {
      at = Date.now() + 60_000
      user("and now this")
      answer()
    } }
}

describe("a notice that is stored when a person stops its parent", () => {
  for (const [kind, notice] of NOTICES) {
    test.each(PERSON_STOPS)(`gets no reminder: ${kind}, stopped %s`, async (_name, end) => {
      const parent = parentAtRest()
      await parent.storeInTurn(notice, end)
      expect(parent.started()).toEqual([false])
      await parent.flush()
      await parent.flush()
      expect(parent.started()).toEqual([false])

      parent.answerLater()
      await parent.flush()
      expect(parent.started()).toEqual([false])
      expect(parent.notifier.getPendingParentWakes().size).toBe(0)
    })

    test(`gets its reminder as before after a program's stop: ${kind}`, async () => {
      const parent = parentAtRest()
      await parent.storeInTurn(notice, PROGRAM_STOP)
      await parent.flush()
      expect(parent.started()).toEqual([false, true])
    })
  }

  test("gets none either when the turn the person stopped was the one it started", async () => {
    for (const [, notice] of NOTICES) {
      const parent = parentAtRest()
      await parent.deliver(notice)
      expect(parent.started()).toEqual([true])
      parent.step(PERSON_STOP)
      await parent.notifier.requeueDispatchedParentWake(PARENT, "session.error")
      await parent.flush()
      await parent.flush()
      expect(parent.started()).toEqual([true])
    }
  })

  test("gets none when the engine stores the Stop only right before the reminder is sent", async () => {
    const parent = parentAtRest()
    await parent.storeInTurn(RESULT, PROGRAM_STOP)
    parent.hooks.beforeLastCheck = () => {
      const index = parent.rows.findLastIndex(({ info }) => info.role === "assistant")
      const row = parent.rows[index]
      if (row) parent.rows[index] = { ...row, info: { ...row.info, ended: "cancel" } }
    }
    await parent.flush()
    await parent.flush()
    expect(parent.started()).toEqual([false])
  })
})

test("a result that comes in after a person's Stop starts a turn unless its switch says queued", async () => {
  const parent = parentAtRest()
  await parent.storeInTurn(RESULT, PERSON_STOP)
  await parent.flush()
  await parent.deliver(SECOND)
  expect(parent.started()).toEqual([false, true])
  expect(JSON.stringify(parent.sent[1]?.parts)).toContain("bg_2")
  expect(JSON.stringify(parent.sent[1]?.parts)).not.toContain("bg_1")
})

test.each(WITHOUT_RUN)("a notice after the Stop that reads like one stored before it is a new one: %s", async (_kind, notice) => {
  const parent = parentAtRest()
  await parent.storeInTurn(notice, { finish: "stop" })
  parent.answerLater()
  await parent.flush()
  expect(parent.notifier.getPendingParentWakes().size).toBe(0)
  parent.rows.splice(0, parent.rows.length, ...parent.rows.map((row) => ({ ...row, info: { ...row.info, time: { created: row.info.time.created - 120_000, completed: row.info.time.created - 119_990 } } })))
  parent.step({ ...PERSON_STOP, time: { created: Date.now() - 50, completed: Date.now() - 40 } })
  await parent.deliver(notice)
  expect(parent.started()).toEqual([false, true])
})

describe("a notice that comes in after a person's Stop", () => {
  for (const [kind, notice] of NOTICES) {
    test.each(PERSON_STOPS)(`starts its turn at once, three seconds later: ${kind}, stopped %s`, async (_name, end) => {
      const parent = parentAtRest()
      parent.personStops(end, 3_000)
      await parent.deliver(notice)
      await parent.flush()
      expect(parent.started()).toEqual([true])
    })
  }

  test("starts its turn hours later too, right after another was stored", async () => {
    const parent = parentAtRest()
    parent.personStops(PERSON_STOP, 3 * 60 * 60_000)
    parent.queue(RESULT, false)
    await parent.flush()
    parent.notifier.recordParentSessionActivity(PARENT)
    await parent.deliver(SECOND)
    await parent.flush()
    expect(parent.started()).toEqual([false, true])
  })

  test("starts one turn when one from before the Stop still waits beside it", async () => {
    const parent = parentAtRest()
    parent.queue(RESULT)
    parent.personStops(PERSON_STOP, 0)
    setSystemTime(Date.now() + 3_000)
    await parent.deliver(SECOND)
    await parent.flush()
    expect(parent.started()).toEqual([true])
    expect(JSON.stringify(parent.sent[0]?.parts)).toContain("bg_2")
  })
})

describe("a notice that still waits to be stored when a person stops its parent", () => {
  for (const [kind, notice] of NOTICES) {
    test(`is stored without a turn: ${kind}`, async () => {
      const parent = parentAtRest()
      parent.queue(notice)
      parent.personStops(PERSON_STOP, 0)
      await parent.flush()
      await parent.flush()
      expect(parent.started()).toEqual([false])
    })

    test(`is stored without a turn when the engine marks the Stop only right before it is sent, on a step that ended long before: ${kind}`, async () => {
      const parent = parentAtRest()
      parent.hooks.beforeLastCheck = parent.markStopped
      await parent.deliver(notice)
      expect(parent.started()).toEqual([])
      await parent.flush()
      await parent.flush()
      expect(parent.started()).toEqual([false])
    })
  }
})

test.each(WITHOUT_RUN)("%s that was stored before the Stop is not sent again when the tab reopens", async (_kind, notice) => {
  const root = mkdtempSync(join(tmpdir(), "omo-person-stop-"))
  try {
    const parent = parentAtRest()
    await parent.storeInTurn(notice, PERSON_STOP)
    await parent.flush()
    const common = { root, argv: [], isAlive: () => false, bashBackgroundManager: { listAll: () => [] } }
    createRunningJobsLedger({ ...common, backgroundManager: { listUnfinishedTasks: () => [], queueSessionNotice: async () => {},
      listUndeliveredParentWakes: () => parent.notifier.listUndeliveredWakes() } }).flush()
    const replayed: string[] = []
    await createRunningJobsLedger({ ...common, pid: process.pid + 1, backgroundManager: { listUnfinishedTasks: () => [],
      queueSessionNotice: async (_sessionID, sentAgain) => { replayed.push(sentAgain) } } }).claimSession(PARENT)
    expect(replayed).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

describe("a call that waits for a child a person stopped", () => {
  const waitFor = (child: ReturnType<typeof parentAtRest>) => {
    __setTimingConfig({ POLL_INTERVAL_MS: 1 })
    return pollSyncSession(unsafeTestValue<Parameters<typeof pollSyncSession>[0]>({ sessionID: "ses_caller", messageID: "msg_caller", agent: "sisyphus", abort: new AbortController().signal }),
      unsafeTestValue<Parameters<typeof pollSyncSession>[1]>({ session: {
        status: async () => ({ data: { [PARENT]: { type: "idle" } } }),
        messages: async () => ({ data: structuredClone(child.rows) }),
      } }), { sessionID: PARENT, agentToUse: "explore", toastManager: null, taskId: undefined, childWakeGraceMs: 1,
        hasPendingParentWake: (id) => child.notifier.getPendingParentWakes().has(id) || child.notifier.hasDispatchedParentWake(id) }, 200)
      .finally(__resetTimingConfig)
  }

  test.each(PERSON_STOPS)("returns although a result was stored in the child's last turn, stopped %s", async (_name, end) => {
    const child = parentAtRest()
    await child.storeInTurn(RESULT, end)
    await child.flush()
    expect(await waitFor(child)).toBeNull()
  })

  test.each(PERSON_STOPS)("returns although a result had started the child's last turn, stopped %s", async (_name, end) => {
    const child = parentAtRest()
    await child.deliver(RESULT)
    child.step({ ...end, time: { created: Date.now(), completed: Date.now() } })
    await child.flush()
    await child.flush()
    expect(child.started()).toEqual([true])
    expect(await waitFor(child)).toBeNull()
  })
})
