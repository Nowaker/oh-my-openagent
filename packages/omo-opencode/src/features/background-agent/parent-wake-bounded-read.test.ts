/// <reference types="bun-types" />
import { afterEach, describe, expect, jest, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { releaseAllPromptAsyncReservationsForTesting } from "../../hooks/shared/prompt-async-gate"
import { TaskRunStore } from "../running-jobs/task-run-store"
import { buildBackgroundTaskNotificationText } from "./background-task-notification-template"
import type { OpencodeClient } from "./opencode-client"
import { ParentHistoryChanges } from "./parent-wake-history-changes"
import { ParentWakeNotifier } from "./parent-wake-notifier"
import { identifyRunWakePart, recoveryPointerText, runWakePromptPart, storedRunNotice, terminalRunIDs } from "./parent-wake-run-notice"
import { readParentWakeSessionMessages } from "./parent-wake-session-inspector"
import { isOpenToolCall } from "./session-stopped-on-error"
import type { ParentWakeSessionMessage } from "./parent-wake-session-message"
import { TaskRunRecovery } from "./task-run-recovery"
import type { BackgroundTask } from "./types"

type NotifierClient = ConstructorParameters<typeof ParentWakeNotifier>[0]["client"]
type Prompt = Parameters<NonNullable<NotifierClient["session"]["promptAsync"]>>[0]

const PAGE = 512
const owner = { id: randomUUID(), hostname: "127.0.0.1", port: 1 }
const id = (index: number) => `msg_${String(index).padStart(6, "0")}`

afterEach(() => {
  jest.useRealTimers()
  releaseAllPromptAsyncReservationsForTesting()
})

/** A parent of one row per 10 s that ends now, paged newest first the way OpenCode serves it. */
function longParent(rows: number, options: { readonly failPage?: number } = {}) {
  const base = Date.now() - rows * 10_000
  const timeOf = (index: number) => base + index * 10_000
  const history: ParentWakeSessionMessage[] = Array.from({ length: rows }, (_, index) => index % 2 === 0
    ? { info: { id: id(index), role: "user", time: { created: timeOf(index) } }, parts: [{ id: `prt_${index}`, type: "text", text: "go on" }] }
    : { info: { id: id(index), role: "assistant", parentID: id(index - 1), finish: "stop", time: { created: timeOf(index), completed: timeOf(index) + 500 } },
      parts: [{ id: `prt_${index}`, type: "text", text: "done" }] })
  const served = { pages: 0 }
  const failing = { page: options.failPage }
  const messages = async ({ query }: { query: { limit?: number; before?: string } }) => {
    const limit = query.limit ?? PAGE
    if (limit === PAGE) served.pages++
    if (limit === PAGE && failing.page === served.pages) return { error: { name: "UnknownError" } }
    const end = query.before === undefined ? history.length : history.findIndex((row) => row.info?.id === query.before)
    const start = Math.max(0, end - limit)
    return { data: structuredClone(history.slice(start, end)), response: { headers: new Headers(start > 0 ? { "x-next-cursor": history[start]?.info?.id ?? "" } : {}) } }
  }
  /** Stores a notice at a row and lets the row after it answer it. */
  const deliver = (parent: string, notice: string, at: number, text = (value: string) => value, answered = true) => {
    const part = runWakePromptPart(identifyRunWakePart(parent, notice), false)
    history[at] = { info: { id: id(at), role: "user", time: { created: timeOf(at) } }, parts: [{ ...part, text: text(part.text), id: `prt_n${at}` }] }
    if (!answered) history[at + 1] = { info: { id: id(at + 1), role: "assistant", parentID: id(at - 2), finish: "stop",
      time: { created: timeOf(at) - 5_000, completed: timeOf(at) - 4_000 } }, parts: [{ id: `prt_e${at}`, type: "text", text: "earlier" }] }
  }
  return { history, served, failing, messages, timeOf, deliver }
}

function runTask(parentSessionId: string, description = "Read"): BackgroundTask & { runId: string } {
  const runId = randomUUID()
  return { id: `bg_${runId}`, runId, parentSessionId, parentMessageId: "msg_parent", agent: "explore", description, prompt: "Read", status: "completed" }
}

const noticeFor = (task: BackgroundTask) =>
  buildBackgroundTaskNotificationText({ task, duration: "1s", statusText: "COMPLETED", allComplete: true, remainingCount: 0 })

/** What Vibeterm did to a stored notice that quotes its metadata tag in the middle of a sentence. */
const quotedTagSplit = (text: string) => text.replaceAll(" `[vibeterm_metadata]", " `\n\n[vibeterm_metadata]")

function recoveryFor(parent: string, fixture: ReturnType<typeof longParent>) {
  const queued: { readonly runs: readonly string[]; readonly reply: boolean }[] = []
  const recovery = new TaskRunRecovery({
    client: unsafeTestValue<OpencodeClient>({ session: { messages: fixture.messages, status: async () => ({ data: {} }),
      get: async () => ({ data: { id: parent, time: {}, metadata: {} } }) } }),
    directory: tmpdir(), ownerIdentity: async () => ({ owner }), hasPendingWake: () => false, owesRun: () => false,
    queue: async (_sessionID, notice, reply) => { queued.push({ runs: terminalRunIDs(notice), reply }) },
  })
  return { recovery, queued }
}

/** A run this process finished, whose record is still stored. */
function finishedRun(recovery: TaskRunRecovery, task: BackgroundTask & { runId: string }, startedAt: number): string {
  const notice = noticeFor(task)
  recovery.start({ ...task, startedAt: new Date(startedAt) }, { owner })
  recovery.terminal({ ...task }, { notification: notice, shouldReply: true })
  return notice
}

function notifierFor(fixture: ReturnType<typeof longParent>, onPrompt?: (request: Prompt) => void, session: Partial<NotifierClient["session"]> = {},
  historyChanges?: ParentHistoryChanges) {
  const prompts: Prompt[] = []
  const client: NotifierClient = { session: { messages: fixture.messages, status: async () => ({ data: {} }),
    promptAsync: async (request) => { prompts.push(request); onPrompt?.(request); return { data: {} } }, ...session } }
  const notifier = new ParentWakeNotifier(
    { client, directory: tmpdir(), historyChanges, enqueueNotificationForParent: async (_sessionID, operation) => { await operation() } },
    { pendingRetryMs: 1_000, acceptedMessageSkewMs: 100, toolCallDeferMaxMs: 5_000, failureRequeueWindowMs: 5_000,
      userMessageInProgressWindowMs: 0, parentSessionActivityInProgressWindowMs: 1_000 })
  return { notifier, prompts }
}

describe("a finished run's record", () => {
  test("#given an old delivered notice whose stored text gained blank lines #when recovery runs #then its record is cleared and nothing is sent", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(6_000)
    const { recovery, queued } = recoveryFor(parent, fixture)
    const task = runTask(parent, "Review the text that quotes a `[vibeterm_metadata]` block")
    const notice = finishedRun(recovery, task, fixture.timeOf(1_000))
    fixture.deliver(parent, notice, 1_200, quotedTagSplit)
    expect(fixture.history[1_200]?.parts?.[0]?.text).toContain("\n\n[vibeterm_metadata]")
    try {
      await recovery.recover(parent)

      expect(new TaskRunStore().list(parent)).toEqual([])
      expect(queued).toEqual([])
      fixture.served.pages = 0
      await recovery.recover(parent)
      expect(fixture.served.pages).toBe(0)
    } finally {
      recovery.close()
      new TaskRunStore().remove(parent, task.runId)
    }
  })

  test("#given an old record whose notice was never stored #when recovery runs #then the record stays and the notice is still owed", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(6_000)
    const { recovery } = recoveryFor(parent, fixture)
    const task = runTask(parent)
    const notice = finishedRun(recovery, task, fixture.timeOf(1_000))
    recovery.close()
    const { notifier, prompts } = notifierFor(fixture)
    try {
      expect(new TaskRunStore().list(parent).map(({ runId }) => runId)).toEqual([task.runId])
      notifier.queuePendingParentWake(parent, notice, {}, true, 60_000)
      await notifier.flushPendingParentWake(parent)
      expect(prompts.map(({ body }) => body.parts[0]?.metadata?.omoParentWake)).toEqual([identifyRunWakePart(parent, notice).key])
    } finally {
      notifier.shutdown()
      new TaskRunStore().remove(parent, task.runId)
    }
  })

  test("#given a stored notice that differs from the one sent #when it is compared #then only a moved metadata tag is accepted", () => {
    const parent = `ses_${randomUUID()}`
    const notice = noticeFor(runTask(parent, "foo bar: a `[vibeterm_metadata]` block"))
    const identity = identifyRunWakePart(parent, notice)
    const part = { ...runWakePromptPart(identity, false), id: "prt_a" }
    const stored = (text: string) => storedRunNotice(identity, [{ info: { id: "msg_a", role: "user", time: { created: 1 } }, parts: [{ ...part, text }] }])

    expect(stored(part.text)).toBe("reply")
    expect(stored(quotedTagSplit(part.text))).toBe("reply")
    for (const changed of [part.text.replace("foo bar", "foobar"), part.text.replace("foo bar", "foo  bar"), part.text.replace("COMPLETED", "CANCELLED")]) {
      expect(changed).not.toBe(part.text)
      expect(stored(changed)).toBe("conflicting")
    }
  })

  test("#given two stored copies of one notice on different pages #when recovery runs #then the duplicate is seen and the record stays", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(3_000)
    const { recovery, queued } = recoveryFor(parent, fixture)
    const task = runTask(parent)
    const notice = finishedRun(recovery, task, fixture.timeOf(1_000))
    fixture.deliver(parent, notice, 1_200)
    fixture.deliver(parent, notice, 2_900)
    try {
      await recovery.recover(parent)

      expect(new TaskRunStore().list(parent)).toHaveLength(1)
      expect(queued).toEqual([])
    } finally {
      recovery.close()
      new TaskRunStore().remove(parent, task.runId)
    }
  })

  test("#given two finished runs, one delivered and one not #when recovery runs #then only the delivered one is cleared", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(3_000)
    const { recovery, queued } = recoveryFor(parent, fixture)
    const delivered = runTask(parent, "quotes a `[vibeterm_metadata]` block"), open = runTask(parent)
    fixture.deliver(parent, finishedRun(recovery, delivered, fixture.timeOf(1_000)), 1_200, quotedTagSplit)
    finishedRun(recovery, open, fixture.timeOf(1_100))
    try {
      await recovery.recover(parent)

      expect(new TaskRunStore().list(parent).map(({ runId }) => runId)).toEqual([open.runId])
      expect(queued.flatMap(({ runs }) => runs)).not.toContain(delivered.runId)
    } finally {
      recovery.close()
      for (const task of [delivered, open]) new TaskRunStore().remove(parent, task.runId)
    }
  })
})

test("#given an old run that is still waiting and a new finished one #when recovery runs #then the parent is read back to the new one only", async () => {
  const parent = `ses_${randomUUID()}`
  const fixture = longParent(12_000)
  const { recovery } = recoveryFor(parent, fixture)
  const store = new TaskRunStore()
  const waiting = runTask(parent), task = runTask(parent)
  store.write({ version: 1, runId: waiting.runId, taskId: waiting.id, parentSessionId: parent, directory: tmpdir(), childSessionId: "ses_child",
    agent: "explore", description: "Waiting", startedAt: fixture.timeOf(100), owner: { ...owner, hostname: "another-machine" } })
  fixture.deliver(parent, finishedRun(recovery, task, fixture.timeOf(11_000)), 11_100)
  try {
    await recovery.recover(parent)

    expect(fixture.served.pages).toBe(2)
    expect(store.list(parent).map(({ runId }) => runId)).toEqual([waiting.runId])
  } finally {
    recovery.close()
    for (const { runId } of [waiting, task]) store.remove(parent, runId)
  }
})

describe("a delivery whose run record is gone", () => {
  test("#given only a reminder's receipt was restored and the result was stored long before it #when it is checked #then the result is found, not listed as lost", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(12_000)
    const task = runTask(parent)
    const notice = noticeFor(task)
    fixture.deliver(parent, notice, 1_000)
    const pointer = identifyRunWakePart(parent, notice, recoveryPointerText(task.runId))
    fixture.history[2_500] = { info: { id: id(2_500), role: "user", time: { created: fixture.timeOf(2_500) } },
      parts: [{ ...runWakePromptPart(pointer, false), id: "prt_pointer" }] }
    const { notifier, prompts } = notifierFor(fixture)
    try {
      notifier.restoreReceipt(parent, { notice, part: pointer, shouldReply: true, dispatchedAt: fixture.timeOf(2_500) })
      await notifier.flushPendingParentWake(parent)

      expect(notifier.hasRunReceipts(parent)).toBe(false)
      expect(notifier.listUndeliveredWakes()).toEqual([])
      expect(prompts).toEqual([])
    } finally {
      notifier.shutdown()
    }
  })

  const receiptFor = (parent: string, notice: string, dispatchedAt: number) =>
    ({ notice, part: identifyRunWakePart(parent, notice), shouldReply: true, dispatchedAt })

  test("#given a sent notice nobody answered #when its receipt is checked #then the parent is read back to the sending only", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(12_000)
    const notice = noticeFor(runTask(parent))
    fixture.deliver(parent, notice, 11_000, undefined, false)
    const { notifier, prompts } = notifierFor(fixture)
    try {
      notifier.restoreReceipt(parent, receiptFor(parent, notice, fixture.timeOf(11_000)))
      await notifier.flushPendingParentWake(parent)

      expect(fixture.served.pages).toBe(2)
      expect(notifier.listUndeliveredWakes()[0]).toMatchObject({ notifications: [notice], holdReason: "admitted-awaiting-consumption" })
      expect(prompts).toEqual([])
    } finally {
      notifier.shutdown()
    }
  })

  test("#given such a notice is held #when another result is flushed #then that result is sent without reading the whole parent", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(12_000)
    const held = noticeFor(runTask(parent)), task = runTask(parent)
    fixture.deliver(parent, held, 11_000, undefined, false)
    const { recovery } = recoveryFor(parent, fixture)
    const fresh = finishedRun(recovery, task, fixture.timeOf(11_500))
    recovery.close()
    const { notifier, prompts } = notifierFor(fixture)
    try {
      notifier.restoreReceipt(parent, receiptFor(parent, held, fixture.timeOf(11_000)))
      notifier.queuePendingParentWake(parent, fresh, {}, true, 60_000)
      await notifier.flushPendingParentWake(parent)

      expect(fixture.served.pages).toBeLessThan(6)
      expect(prompts.map(({ body }) => body.parts[0]?.metadata?.omoParentWake)).toEqual([identifyRunWakePart(parent, fresh).key])
    } finally {
      notifier.shutdown()
      new TaskRunStore().remove(parent, task.runId)
    }
  })

  test("#given a notice with two receipts #when they are checked #then the parent is read back to the first sending", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(12_000)
    const notice = noticeFor(runTask(parent))
    fixture.deliver(parent, notice, 9_000)
    const { notifier, prompts } = notifierFor(fixture)
    try {
      notifier.restoreReceipt(parent, receiptFor(parent, notice, fixture.timeOf(11_000)))
      notifier.restoreReceipt(parent, receiptFor(parent, notice, fixture.timeOf(9_000)))
      await notifier.flushPendingParentWake(parent)

      expect(notifier.hasRunReceipts(parent)).toBe(false)
      expect(fixture.served.pages).toBe(6)
      expect(prompts).toEqual([])
    } finally {
      notifier.shutdown()
    }
  })

  test("#given a stored notice whose sending is not on record #when it is queued again #then the whole parent is read and it is not sent twice", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(12_000)
    const notice = noticeFor(runTask(parent))
    fixture.deliver(parent, notice, 1_000)
    const { notifier, prompts } = notifierFor(fixture)
    try {
      notifier.queuePendingParentWake(parent, notice, {}, true, 60_000)
      await notifier.flushPendingParentWake(parent)

      expect(fixture.served.pages).toBeGreaterThan(20)
      expect(prompts).toEqual([])
    } finally {
      notifier.shutdown()
    }
  })

  test("#given a notice queued again beside its own receipt #when it is flushed #then its first sending limits the read and it is not sent twice", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(12_000)
    const notice = noticeFor(runTask(parent))
    fixture.deliver(parent, notice, 11_000, undefined, false)
    const { notifier, prompts } = notifierFor(fixture)
    try {
      notifier.restoreReceipt(parent, receiptFor(parent, notice, fixture.timeOf(11_000)))
      notifier.queuePendingParentWake(parent, notice, {}, true, 60_000)
      await notifier.flushPendingParentWake(parent)

      expect(fixture.served.pages).toBeLessThan(6)
      expect(prompts.map(({ body }) => body.parts[0]?.metadata?.omoParentWake)).not.toContain(identifyRunWakePart(parent, notice).key)
    } finally {
      notifier.shutdown()
    }
  })

  test.each([50, 80, 3_600])("#given a stored time %d s before the recorded sending #when the receipt is checked #then it is found and never sent again", async (behind) => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(12_000)
    const notice = noticeFor(runTask(parent))
    // The last row of the third page, which the recorded time alone does not always reach.
    const at = 12_000 - 2 * PAGE - 1
    fixture.deliver(parent, notice, at, undefined, false)
    const { notifier, prompts } = notifierFor(fixture)
    try {
      notifier.restoreReceipt(parent, receiptFor(parent, notice, fixture.timeOf(at) + behind * 1_000))
      await notifier.flushPendingParentWake(parent)

      expect(notifier.listUndeliveredWakes()[0]?.holdReason).toBe("admitted-awaiting-consumption")
      expect(fixture.served.pages).toBe(3)
      expect(prompts).toEqual([])
    } finally {
      notifier.shutdown()
    }
  })

  test("#given a turn stopped without reading a notice stored 100 s before its recorded sending #when its receipt is checked #then the reminder is sent", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(12_000)
    const task = runTask(parent)
    const notice = noticeFor(task)
    const at = 12_000 - 2 * PAGE - 2
    fixture.deliver(parent, notice, at, undefined, false)
    fixture.history[at] = { ...fixture.history[at], parts: [{ ...runWakePromptPart(identifyRunWakePart(parent, notice), true), id: "prt_deposit" }] }
    const { notifier, prompts } = notifierFor(fixture)
    try {
      notifier.restoreReceipt(parent, { ...receiptFor(parent, notice, fixture.timeOf(at) + 100_000), admitOnly: true })
      await notifier.flushPendingParentWake(parent)

      expect(prompts.map(({ body }) => body.parts[0]?.metadata?.omoParentWake))
        .toEqual([identifyRunWakePart(parent, notice, recoveryPointerText(task.runId)).key])
    } finally {
      notifier.shutdown()
    }
  })

  /** Lets a test move the clock on. */
  function movedClock() {
    const real = Date.now
    const clock = { ahead: 0, [Symbol.dispose]: () => { Date.now = real } }
    Date.now = () => real() + clock.ahead
    return clock
  }

  test("#given a sent notice that is not stored #when its parent works through 20 turns in two hours #then the whole parent is read ever more rarely", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(12_000)
    const changes = new ParentHistoryChanges()
    const { notifier, prompts } = notifierFor(fixture, undefined, {}, changes)
    using clock = movedClock()
    const pages: number[] = []
    try {
      notifier.restoreReceipt(parent, receiptFor(parent, noticeFor(runTask(parent)), fixture.timeOf(11_000)))
      for (let turn = 0; turn <= 20; turn++) {
        clock.ahead = turn * 6 * 60_000
        changes.record({ type: "session.idle", properties: { sessionID: parent } })
        fixture.served.pages = 0
        await notifier.flushPendingParentWake(parent)
        pages.push(fixture.served.pages)
      }

      expect(pages.flatMap((count, turn) => count === 24 ? [turn] : [])).toEqual([0, 2, 6, 13])
      expect(pages.filter((count) => count !== 24)).toEqual(Array.from({ length: 17 }, () => 2))
      expect(notifier.listUndeliveredWakes()[0]?.holdReason).toBe("admission-unconfirmed")
      expect(prompts).toEqual([])
    } finally {
      notifier.shutdown()
    }
  })

  test("#given a read of the whole parent that fails on the way #when the receipt is checked again #then that counts as a try", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(12_000, { failPage: 5 })
    const { notifier } = notifierFor(fixture)
    try {
      notifier.restoreReceipt(parent, receiptFor(parent, noticeFor(runTask(parent)), fixture.timeOf(11_000)))
      await notifier.flushPendingParentWake(parent)
      expect(fixture.served.pages).toBe(5)

      fixture.served.pages = 0
      await notifier.flushPendingParentWake(parent)
      expect(fixture.served.pages).toBe(2)
    } finally {
      notifier.shutdown()
    }
  })

  test.each([
    { kind: "a background result", notice: (parent: string) => noticeFor(runTask(parent)) },
    { kind: "another notice", notice: () => "<system-reminder>\n[MONITOR]\nThe build is through.\n</system-reminder>" },
  ])("#given $kind stays unanswered here for a day #when its receipt is checked #then the parent is told once, without a turn", async ({ notice: noticeIn }) => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(12_000)
    const notice = noticeIn(parent)
    fixture.deliver(parent, notice, 11_000, undefined, false)
    const { notifier, prompts } = notifierFor(fixture)
    using clock = movedClock()
    try {
      notifier.restoreReceipt(parent, receiptFor(parent, notice, fixture.timeOf(11_000)))
      await notifier.flushPendingParentWake(parent)
      expect([notifier.hasRunReceipts(parent), prompts.length]).toEqual([true, 0])

      clock.ahead = 24 * 60 * 60_000
      for (let check = 0; check < 3; check++) await notifier.flushPendingParentWake(parent)
      expect(notifier.hasRunReceipts(parent)).toBe(false)
      expect(prompts.map(({ body }) => body.noReply)).toEqual([true])
      expect(prompts[0]?.body.parts[0]?.text).toContain("Already in this session")
    } finally {
      notifier.shutdown()
    }
  })

  test.each([
    { sending: "was stored", stored: true, told: "Already in this session" },
    { sending: "got lost", stored: false, told: "These background tasks ended over a day ago" },
  ])("#given a result sent without a turn $sending and its reminder is still owed after a day #when it is flushed #then the parent is told once and no turn is started", async ({ stored, told }) => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(1_000)
    const task = runTask(parent)
    const notice = noticeFor(task)
    const { notifier, prompts } = notifierFor(fixture, ({ body }) => {
      if (!stored) return
      const at = fixture.history.length
      fixture.history.push({ info: { id: id(at), role: "user", time: { created: Date.now() } }, parts: body.parts.map((part, index) => ({ ...part, id: `prt_s${at}_${index}` })) })
    })
    using clock = movedClock()
    try {
      notifier.recordParentSessionActivity(parent)
      notifier.queuePendingParentWake(parent, notice, {}, true, 60_000)
      await notifier.flushPendingParentWake(parent)
      expect(prompts.map(({ body }) => body.noReply)).toEqual([true])

      clock.ahead = 25 * 60 * 60_000
      for (let check = 0; check < 3; check++) await notifier.flushPendingParentWake(parent)
      expect(prompts.map(({ body }) => body.noReply)).toEqual([true, true])
      expect(prompts[1]?.body.parts[0]?.text).toContain(told)
      expect(prompts[1]?.body.parts[0]?.text).toContain(task.id)
      expect(notifier.listUndeliveredWakes().flatMap(({ notifications }) => notifications)).not.toContain(notice)
    } finally {
      notifier.shutdown()
    }
  })

  test("#given the time a notice was stored by #when its receipt is gone #then the time is kept only while the run has a record", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(3_000)
    const recorded = runTask(parent), other = runTask(parent)
    const { recovery } = recoveryFor(parent, fixture)
    finishedRun(recovery, recorded, fixture.timeOf(2_000))
    recovery.close()
    const { notifier } = notifierFor(fixture)
    const known = (task: BackgroundTask) => notifier.noticeStoredBy(parent, identifyRunWakePart(parent, noticeFor(task)).key) !== undefined
    try {
      for (const [task, at] of [[recorded, 2_500], [other, 2_600]] as const) {
        fixture.deliver(parent, noticeFor(task), at)
        notifier.restoreReceipt(parent, { ...receiptFor(parent, noticeFor(task), fixture.timeOf(at)), storedBy: fixture.timeOf(at) + 100 })
      }
      expect([known(recorded), known(other)]).toEqual([true, true])
      await notifier.flushPendingParentWake(parent)
      expect(notifier.hasRunReceipts(parent)).toBe(false)
      expect([known(recorded), known(other)]).toEqual([true, false])

      new TaskRunStore().remove(parent, recorded.runId)
      notifier.settleRunNotice(parent, noticeFor(recorded))
      expect(known(recorded)).toBe(false)
    } finally {
      notifier.shutdown()
      new TaskRunStore().remove(parent, recorded.runId)
    }
  })

  test("#given an old receipt is restored while the parent is read for a recent one #when that read ends #then the old result waits for its own read and is not listed as lost", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(12_000)
    const old = noticeFor(runTask(parent)), recent = noticeFor(runTask(parent))
    fixture.deliver(parent, old, 1_000)
    fixture.deliver(parent, recent, 11_000, undefined, false)
    let restored = false
    const { notifier, prompts } = notifierFor(fixture, undefined, { messages: async (request) => {
      if (!restored) {
        restored = true
        notifier.restoreReceipt(parent, receiptFor(parent, old, fixture.timeOf(1_000)))
      }
      return fixture.messages(request)
    } })
    const owed = () => notifier.listUndeliveredWakes().flatMap(({ notifications }) => notifications)
    try {
      notifier.restoreReceipt(parent, receiptFor(parent, recent, fixture.timeOf(11_000)))
      await notifier.flushPendingParentWake(parent)
      expect(fixture.served.pages).toBe(2)
      expect(owed().toSorted()).toEqual([old, recent].toSorted())

      await notifier.flushPendingParentWake(parent)
      expect(owed()).toEqual([recent])
      expect(prompts).toEqual([])
    } finally {
      notifier.shutdown()
    }
  })

  test("#given the step that ran when a notice arrived is on the page before the limit #when the receipt is checked #then that page is read too and the notice settles", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(12_000)
    const notice = noticeFor(runTask(parent))
    const edge = 12_000 - 2 * PAGE, at = edge + 8, ends = at + 6
    const message = (index: number) => ({ info: { id: id(index), role: "user", time: { created: fixture.timeOf(index) } }, parts: [{ id: `prt_${index}`, type: "text", text: "more" }] })
    fixture.history[edge - 1] = { info: { id: id(edge - 1), role: "assistant", parentID: id(edge - 2), finish: "tool-calls",
      time: { created: fixture.timeOf(edge - 1), completed: fixture.timeOf(ends) } }, parts: [{ id: "prt_tool", type: "tool", state: { status: "completed" } }] }
    for (let index = edge; index < ends; index++) fixture.history[index] = message(index)
    fixture.deliver(parent, notice, at)
    fixture.history[ends] = { info: { id: id(ends), role: "assistant", parentID: id(ends - 1), finish: "stop",
      time: { created: fixture.timeOf(ends), completed: fixture.timeOf(ends) + 500 } }, parts: [{ id: "prt_answer", type: "text", text: "done" }] }
    const { notifier, prompts } = notifierFor(fixture)
    try {
      notifier.restoreReceipt(parent, { ...receiptFor(parent, notice, fixture.timeOf(at)), storedBy: fixture.timeOf(at) + 100 })
      await notifier.flushPendingParentWake(parent)

      expect(fixture.served.pages).toBe(3)
      expect(notifier.hasRunReceipts(parent)).toBe(false)
      expect(prompts).toEqual([])
    } finally {
      notifier.shutdown()
    }
  })

  test("#given a reminder was sent long after its notice #when the reminder's receipt is checked #then its own sending is the limit", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(12_000)
    const task = runTask(parent)
    const notice = noticeFor(task)
    fixture.deliver(parent, notice, 9_000, undefined, false)
    const pointer = identifyRunWakePart(parent, notice, recoveryPointerText(task.runId))
    fixture.history[11_000] = { info: { id: id(11_000), role: "user", time: { created: fixture.timeOf(11_000) } },
      parts: [{ ...runWakePromptPart(pointer, false), id: "prt_pointer" }] }
    const { notifier, prompts } = notifierFor(fixture)
    try {
      notifier.restoreReceipt(parent, { notice, part: pointer, shouldReply: true, dispatchedAt: fixture.timeOf(11_000) })
      await notifier.flushPendingParentWake(parent)

      expect(fixture.served.pages).toBe(2)
      expect(notifier.hasRunReceipts(parent)).toBe(false)
      expect(prompts).toEqual([])
    } finally {
      notifier.shutdown()
    }
  })

  test.each([
    { answer: "accepted the sending", result: { data: {} }, known: true },
    { answer: "failed after it", result: { error: { name: "UnknownError" } }, known: false },
  ])("#given OpenCode $answer #when the receipt is saved #then the time it was stored by is known: $known", async ({ result, known }) => {
    const parent = `ses_${randomUUID()}`
    const { notifier } = notifierFor(longParent(100), undefined, { promptAsync: async () => result })
    try {
      const before = Date.now()
      notifier.queuePendingParentWake(parent, noticeFor(runTask(parent)), {}, true, 60_000)
      await notifier.flushPendingParentWake(parent)

      const receipt = notifier.listUndeliveredWakes()[0]?.receipts?.[0]
      if (!receipt) throw new Error("the sending left no receipt")
      if (known) {
        expect(receipt.storedBy).toBeGreaterThanOrEqual(before)
        expect(receipt.storedBy).toBeLessThanOrEqual(Date.now())
      } else expect(receipt.storedBy).toBeUndefined()
      expect(receipt.neverSeen).toBe(known ? undefined : true)
    } finally {
      notifier.shutdown()
    }
  })

  test("#given the stored notice is edited or removed after a check #when the next check runs #then it sees the change", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(3_000)
    const notice = noticeFor(runTask(parent))
    const key = identifyRunWakePart(parent, notice)
    fixture.deliver(parent, notice, 2_000)
    const read = async () => storedRunNotice(key, (await readParentWakeSessionMessages({ session: { messages: fixture.messages } },
      { sessionID: parent, directory: tmpdir(), scanOlder: true }))?.messages ?? [])
    expect(await read()).toBe("consumed")

    const part = fixture.history[2_000]?.parts?.[0]
    if (!part?.text) throw new Error("fixture notice missing")
    fixture.history[2_000] = { ...fixture.history[2_000], parts: [{ ...part, text: part.text.replace("COMPLETED", "CANCELLED") }] }
    expect(await read()).toBe("conflicting")
    fixture.history.splice(2_000, 1)
    expect(await read()).toBe("absent")
  })
})

describe("a delivery over a day old that is no background result", () => {
  const LOST_JOB = "<system-reminder>\n[BACKGROUND JOBS LOST]\nOpenCode stopped while a monitor was running.\n</system-reminder>"
  const hide = (fixture: ReturnType<typeof longParent>, visible: string) => {
    const part = fixture.history[1_000]?.parts?.[0]
    fixture.history[1_000] = { ...fixture.history[1_000], parts: [{ ...part, synthetic: true, ignored: true }, { id: "prt_visible", type: "text", text: visible }] }
  }
  const compactAt = (fixture: ReturnType<typeof longParent>, at: number) => {
    fixture.history[at] = { info: { id: id(at), role: "user", time: { created: fixture.timeOf(at) } }, parts: [{ id: `prt_c${at}`, type: "compaction" }] }
    fixture.history[at + 1] = { info: { id: id(at + 1), role: "assistant", parentID: id(at), summary: true, finish: "stop",
      time: { created: fixture.timeOf(at + 1), completed: fixture.timeOf(at + 1) + 500 } }, parts: [{ id: `prt_s${at}`, type: "text", text: "summary" }] }
  }

  test.each([
    { stored: "and is still visible", settled: true, repeated: false, change: () => {} },
    { stored: "and was read before a compaction cut it away", settled: true, repeated: false, change: (fixture: ReturnType<typeof longParent>) => compactAt(fixture, 1_100) },
    { stored: "as a hidden part of a batch with a visible text", settled: true, repeated: false, change: (fixture: ReturnType<typeof longParent>) => hide(fixture, "Review these background results.") },
    { stored: "as a hidden part without a visible text", settled: true, repeated: true, change: (fixture: ReturnType<typeof longParent>) => hide(fixture, "") },
    { stored: "and was cut away before anything read it", settled: true, repeated: true, change: (fixture: ReturnType<typeof longParent>) => compactAt(fixture, 1_001) },
    { stored: "but was edited since", settled: false, repeated: false, change: (fixture: ReturnType<typeof longParent>) => {
      const part = fixture.history[1_000]?.parts?.[0]
      fixture.history[1_000] = { ...fixture.history[1_000], parts: [{ ...part, text: part?.text?.replace("a monitor", "a command") }] }
    } },
    { stored: "but was removed or undone since", settled: true, repeated: false, change: (fixture: ReturnType<typeof longParent>) => { fixture.history.splice(1_000, 1) } },
  ])("#given it was stored once $stored #when its receipt is checked #then settled is $settled, and repeated once without a turn is $repeated", async ({ settled, repeated, change }) => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(12_000)
    fixture.deliver(parent, LOST_JOB, 1_000)
    change(fixture)
    const { notifier, prompts } = notifierFor(fixture)
    try {
      notifier.restoreReceipt(parent, { notice: LOST_JOB, part: identifyRunWakePart(parent, LOST_JOB), shouldReply: true, dispatchedAt: fixture.timeOf(1_000) })
      await notifier.flushPendingParentWake(parent)
      expect(notifier.hasRunReceipts(parent)).toBe(!settled)
      expect(prompts.map(({ body }) => body.noReply)).toEqual(repeated ? [true] : [])
      if (repeated) expect(prompts[0]?.body.parts[0]?.text).toContain("OpenCode stopped while a monitor was running.")

      fixture.served.pages = 0
      await notifier.flushPendingParentWake(parent)
      expect(fixture.served.pages).toBe(0)
      expect(prompts).toHaveLength(repeated ? 1 : 0)
    } finally {
      notifier.shutdown()
    }
  })
})

describe("a notice over a day old that is not in its parent", () => {
  const LOST_JOB = "<system-reminder>\n[BACKGROUND JOBS LOST]\nOpenCode stopped while a monitor was running.\n</system-reminder>"
  const receipt = (parent: string, dispatchedAt: number) =>
    ({ notice: LOST_JOB, part: identifyRunWakePart(parent, LOST_JOB), shouldReply: true, dispatchedAt, neverSeen: true as const })

  test("#given its sending was never confirmed and no read found it #when its receipt is checked #then it is given to the parent once, without a turn", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(12_000)
    const { notifier, prompts } = notifierFor(fixture)
    try {
      notifier.restoreReceipt(parent, receipt(parent, fixture.timeOf(1_000)))
      for (let check = 0; check < 3; check++) await notifier.flushPendingParentWake(parent)

      expect(prompts.map(({ body }) => body.noReply)).toEqual([true])
      expect(prompts[0]?.body.parts[0]?.text).toContain("OpenCode stopped while a monitor was running.")
      expect(notifier.hasRunReceipts(parent)).toBe(false)
    } finally {
      notifier.shutdown()
    }
  })

  test("#given an earlier read had found it and a person removed it since #when a day has passed #then its receipt ends and nothing is sent", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(12_000)
    fixture.deliver(parent, LOST_JOB, 11_000, undefined, false)
    const { notifier, prompts } = notifierFor(fixture)
    const real = Date.now
    try {
      notifier.restoreReceipt(parent, receipt(parent, fixture.timeOf(11_000)))
      await notifier.flushPendingParentWake(parent)
      expect(notifier.listUndeliveredWakes()[0]?.receipts?.[0]?.neverSeen).toBeUndefined()

      fixture.history.splice(11_000, 1)
      Date.now = () => real() + 24 * 60 * 60_000
      for (let check = 0; check < 3; check++) await notifier.flushPendingParentWake(parent)
      expect(notifier.hasRunReceipts(parent)).toBe(false)
      expect(prompts).toEqual([])
    } finally {
      Date.now = real
      notifier.shutdown()
    }
  })
})

test("#given an undo that is not final and cuts an old notice #when an unrelated result is flushed #then the old receipt is kept until the undo is taken back", async () => {
  const parent = `ses_${randomUUID()}`
  const notice = "<system-reminder>\n[BACKGROUND JOBS LOST]\nOpenCode stopped while a monitor was running.\n</system-reminder>"
  const fixture = longParent(12_000)
  fixture.deliver(parent, notice, 1_000)
  const undo: { revert: { messageID: string } | null } = { revert: { messageID: id(1_000) } }
  const { notifier, prompts } = notifierFor(fixture, undefined, { get: async () => ({ data: { id: parent, revert: undo.revert } }) })
  const owed = () => notifier.listUndeliveredWakes().flatMap(({ notifications }) => notifications)
  try {
    notifier.restoreReceipt(parent, { notice, part: identifyRunWakePart(parent, notice), shouldReply: true, dispatchedAt: fixture.timeOf(1_000) })
    notifier.queuePendingParentWake(parent, noticeFor(runTask(parent)), {}, true, 60_000)
    await notifier.flushPendingParentWake(parent)
    expect(prompts).toHaveLength(1)
    expect(owed()).toContain(notice)

    await notifier.flushPendingParentWake(parent)
    expect(owed()).toContain(notice)

    undo.revert = null
    await notifier.flushPendingParentWake(parent)
    expect(owed()).not.toContain(notice)
    expect(prompts).toHaveLength(1)
  } finally {
    notifier.shutdown()
  }
})

describe("the parent history reader", () => {
  const input = () => ({ sessionID: `ses_${randomUUID()}`, directory: tmpdir(), scanOlder: true })

  test("#given a page that fails half way #when the parent is read #then the history counts as incomplete and nothing is sent", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(3_000, { failPage: 3 })
    const notice = noticeFor(runTask(parent))
    const { notifier, prompts } = notifierFor(fixture)
    try {
      notifier.queuePendingParentWake(parent, notice, {}, true, 60_000)
      await notifier.flushPendingParentWake(parent)
      expect(prompts).toEqual([])
      expect(notifier.listUndeliveredWakes().map(({ notifications }) => notifications)).toEqual([[notice]])

      fixture.failing.page = undefined
      await notifier.flushPendingParentWake(parent)
      expect(prompts).toHaveLength(1)
    } finally {
      notifier.shutdown()
    }
  })

  test("#given a parent of more than 64 pages and a result without a record #when it is flushed #then the whole parent is read and the result is sent", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(PAGE * 65 + 10)
    const { notifier, prompts } = notifierFor(fixture)
    try {
      notifier.queuePendingParentWake(parent, noticeFor(runTask(parent)), {}, true, 60_000)
      await notifier.flushPendingParentWake(parent)
      expect(fixture.served.pages).toBeGreaterThanOrEqual(66)
      expect(prompts).toHaveLength(1)
    } finally {
      notifier.shutdown()
    }
  })

  test("#given tool calls whose results go back to the model and ones that do not #when a page is read #then the rows kept still tell them apart", async () => {
    const row = { info: { id: "msg_a", role: "assistant", finish: "stop", time: { created: 1, completed: 2 } }, parts: [
      { id: "prt_own", type: "tool", state: { status: "completed", output: "ok" } },
      { id: "prt_provider", type: "tool", metadata: { providerExecuted: true, item: "x".repeat(2_000) }, state: { status: "completed", output: "ok" } },
      { id: "prt_cut", type: "tool", state: { status: "error", error: "aborted", metadata: { interrupted: true } } }] }
    const read = await readParentWakeSessionMessages({ session: { messages: async () => ({ data: [row], response: { headers: new Headers() } }) } }, input())

    expect(row.parts.map(isOpenToolCall)).toEqual([true, false, false])
    expect(read?.messages[0]?.parts?.map(isOpenToolCall)).toEqual([true, false, false])
    expect(JSON.stringify(read?.messages).length).toBeLessThan(1_000)
  })

  test("#given large tool output, attachments and prompts #when a page is read #then the rows kept hold none of them", async () => {
    const heavy = "x".repeat(20_000)
    const row = { info: { id: "msg_a", role: "assistant", system: heavy, summary: { diffs: [{ patch: heavy }] }, time: { created: 1, completed: 2 } }, parts: [
      { id: "prt_a", type: "tool", tool: "question", metadata: { provider: heavy }, state: { status: "error", error: "The user dismissed this question", input: { heavy }, output: heavy,
        metadata: { interrupted: true, output: heavy }, time: { start: 1, end: 2 } } },
      { id: "prt_b", type: "file", url: heavy, mime: "image/png" },
      { id: "prt_c", type: "reasoning", text: "thought", metadata: { signature: heavy } },
      { id: "prt_d", type: "text", text: "answer", metadata: { omoParentWake: "key" } }] }
    const read = await readParentWakeSessionMessages({ session: { messages: async () => ({ data: [row], response: { headers: new Headers() } }) } }, input())

    expect(JSON.stringify(read?.messages).length).toBeLessThan(1_000)
    expect(read?.messages[0]?.parts).toEqual([
      { id: "prt_a", type: "tool", tool: "question", state: { status: "error", error: "The user dismissed this question", metadata: { interrupted: true }, time: { start: 1, end: 2 } } },
      { id: "prt_b", type: "file", mime: "image/png" },
      { id: "prt_c", type: "reasoning", text: "thought" },
      { id: "prt_d", type: "text", text: "answer", metadata: { omoParentWake: "key" } }] as never)
  })
})
