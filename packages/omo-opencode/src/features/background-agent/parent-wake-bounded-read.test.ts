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
import { ParentReceiptHistory } from "./parent-receipt-history"
import { ParentWakeDispatchedTracker } from "./parent-wake-dispatched-tracker"
import { ParentWakeNotifier } from "./parent-wake-notifier"
import { KEYED_FALLBACK_POINTER, presentRunWakeParts } from "./parent-wake-recovery-batch"
import { identifyRunWakePart, recoveryPointerText, runWakePromptPart, storedRunNotice, terminalRunIDs } from "./parent-wake-run-notice"
import { ParentWakeSessionInspector, readParentWakeSessionMessages } from "./parent-wake-session-inspector"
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

/** A notice in the form used before, which kept a quoted tag as it was. */
const oldNoticeFor = (task: BackgroundTask & { runId: string }) =>
  `<system-reminder>\n[BACKGROUND TASK COMPLETED]\n<task-id>${task.id}</task-id>\n<run-id>${task.runId}</run-id>\n<summary>${task.description}</summary>\n</system-reminder>`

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
function finishedRun(recovery: TaskRunRecovery, task: BackgroundTask & { runId: string }, startedAt: number, notice = noticeFor(task)): string {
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
    const notice = finishedRun(recovery, task, fixture.timeOf(1_000), oldNoticeFor(task))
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
    const notice = oldNoticeFor(runTask(parent, "foo bar: a `[vibeterm_metadata]` block"))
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
    fixture.deliver(parent, finishedRun(recovery, delivered, fixture.timeOf(1_000), oldNoticeFor(delivered)), 1_200, quotedTagSplit)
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

  test.each([
    { sent: "100 s before its recorded sending", behind: 100_000, waited: false },
    { sent: "over a day ago", behind: 0, waited: true },
  ])("#given a turn stopped without reading a notice stored $sent #when its receipt is checked #then the reminder is sent", async ({ behind, waited }) => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(12_000)
    const task = runTask(parent)
    const notice = noticeFor(task)
    const at = 12_000 - 2 * PAGE - 2
    fixture.deliver(parent, notice, at, undefined, false)
    fixture.history[at] = { ...fixture.history[at], parts: [{ ...runWakePromptPart(identifyRunWakePart(parent, notice), true), id: "prt_deposit" }] }
    const { notifier, prompts } = notifierFor(fixture)
    using clock = movedClock()
    try {
      notifier.restoreReceipt(parent, { ...receiptFor(parent, notice, fixture.timeOf(at) + behind), admitOnly: true })
      if (waited) clock.ahead = 25 * 60 * 60_000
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

  test.each([1, 5])("#given a read of the whole parent that fails at page %d #when the receipt is checked again #then that counts as a try", async (failPage) => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(12_000, { failPage })
    const { notifier } = notifierFor(fixture)
    try {
      notifier.restoreReceipt(parent, receiptFor(parent, noticeFor(runTask(parent)), fixture.timeOf(11_000)))
      await notifier.flushPendingParentWake(parent)
      expect(fixture.served.pages).toBe(failPage)

      fixture.failing.page = undefined
      fixture.served.pages = 0
      await notifier.flushPendingParentWake(parent)
      expect(fixture.served.pages).toBe(2)
    } finally {
      notifier.shutdown()
    }
  })

  /** The checks, one every `everyMs`, that read more than the newest pages. */
  async function farReads(parent: string, fixture: ReturnType<typeof longParent>, notifier: ParentWakeNotifier, clock: { ahead: number }, checks: number, everyMs: number) {
    const far: number[] = []
    for (let check = 0; check < checks; check++) {
      clock.ahead = check * everyMs
      fixture.served.pages = 0
      await notifier.flushPendingParentWake(parent)
      if (fixture.served.pages > 3) far.push(check)
    }
    return far
  }

  const HOUR = 60 * 60_000

  test("#given a sent notice that is never found #when it is checked every hour for a week #then the wait stops growing at one whole read a day", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(12_000)
    const { notifier, prompts } = notifierFor(fixture)
    using clock = movedClock()
    try {
      notifier.restoreReceipt(parent, receiptFor(parent, noticeFor(runTask(parent)), Date.now()))

      expect(await farReads(parent, fixture, notifier, clock, 7 * 24, HOUR)).toEqual([0, 1, 2, 3, 5, 8, 14, 25, 47, 71, 95, 119, 143, 167])
      expect(notifier.listUndeliveredWakes()[0]?.holdReason).toBe("admission-unconfirmed")
      expect(prompts).toEqual([])
    } finally {
      notifier.shutdown()
    }
  })

  test("#given a stored notice that stays unanswered here for days #when it is checked every hour #then nothing ends or is sent, and the reads back to it get rare", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(12_000)
    const notice = noticeFor(runTask(parent))
    fixture.deliver(parent, notice, 9_000, undefined, false)
    const { notifier, prompts } = notifierFor(fixture)
    using clock = movedClock()
    try {
      notifier.restoreReceipt(parent, receiptFor(parent, notice, fixture.timeOf(9_000)))
      const far = await farReads(parent, fixture, notifier, clock, 4 * 24, HOUR)

      // Sent 8.3 h before the first check: read back to it at every check until it is a day old.
      expect(far.filter((check) => check < 16)).toHaveLength(16)
      expect(far.filter((check) => check >= 16)).toEqual([16, 17, 18, 19, 21, 24, 30, 41, 63, 87])
      expect(notifier.listUndeliveredWakes()[0]).toMatchObject({ notifications: [notice], holdReason: "admitted-awaiting-consumption" })
      expect(notifier.listUndeliveredWakes()[0]?.receipts?.[0]?.shouldReply).toBe(true)
      expect(prompts).toEqual([])
    } finally {
      notifier.shutdown()
    }
  })

  test("#given a notice over a day old waits for its next far read #when the parent answers it #then the newest page settles it at once", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(12_000)
    const notice = noticeFor(runTask(parent))
    fixture.deliver(parent, notice, 11_998, undefined, false)
    const { notifier } = notifierFor(fixture)
    using clock = movedClock()
    try {
      notifier.restoreReceipt(parent, receiptFor(parent, notice, fixture.timeOf(11_998)))
      clock.ahead = 25 * HOUR
      await notifier.flushPendingParentWake(parent)
      await notifier.flushPendingParentWake(parent)
      expect(notifier.hasRunReceipts(parent)).toBe(true)

      fixture.history.push({ info: { id: id(12_000), role: "assistant", parentID: id(11_998), finish: "stop", time: { created: Date.now(), completed: Date.now() } },
        parts: [{ id: "prt_answer", type: "text", text: "done" }] })
      fixture.served.pages = 0
      await notifier.flushPendingParentWake(parent)
      expect(notifier.hasRunReceipts(parent)).toBe(false)
      expect(fixture.served.pages).toBe(1)
    } finally {
      notifier.shutdown()
    }
  })

  test("#given a wake whose notice was sent over a day ago and is not found #when it is flushed again #then the parent is not read back once more and nothing is sent", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(12_000)
    const notice = noticeFor(runTask(parent))
    const { notifier, prompts } = notifierFor(fixture)
    using clock = movedClock()
    try {
      notifier.restoreReceipt(parent, receiptFor(parent, notice, fixture.timeOf(11_000)))
      notifier.queuePendingParentWake(parent, notice, {}, true, 60_000)
      clock.ahead = 25 * HOUR
      await notifier.flushPendingParentWake(parent)
      expect(fixture.served.pages).toBeGreaterThanOrEqual(24)

      fixture.served.pages = 0
      await notifier.flushPendingParentWake(parent)
      expect(fixture.served.pages).toBeLessThan(4)
      expect(prompts).toEqual([])
    } finally {
      notifier.shutdown()
    }
  })

  test("#given the turn that had a notice runs for over a day and past the newest page #when it ends #then the next check looks back and settles it", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(3_000)
    const notice = noticeFor(runTask(parent))
    const at = 1_000
    fixture.deliver(parent, notice, at)
    const step = (index: number, finish: string, part: object) => ({ info: { id: id(index), role: "assistant", parentID: id(at), finish,
      time: { created: fixture.timeOf(index), completed: fixture.timeOf(index) + 500 } }, parts: [{ id: `prt_${index}`, ...part }] }) as ParentWakeSessionMessage
    for (let index = at + 1; index < 3_000; index++) fixture.history[index] = step(index, "tool-calls", { type: "tool", state: { status: "completed" } })
    const { notifier, prompts } = notifierFor(fixture)
    using clock = movedClock()
    try {
      notifier.restoreReceipt(parent, receiptFor(parent, notice, fixture.timeOf(at)))
      clock.ahead = 25 * HOUR
      const pages: number[] = []
      const check = async () => { fixture.served.pages = 0; await notifier.flushPendingParentWake(parent); pages.push(fixture.served.pages) }
      await check()
      await check()
      expect(notifier.hasRunReceipts(parent)).toBe(true)
      fixture.history.push(step(3_000, "stop", { type: "text", text: "done" }))
      await check()

      expect(notifier.hasRunReceipts(parent)).toBe(false)
      expect(pages).toEqual([4, 1, 4])
      expect(prompts).toEqual([])
    } finally {
      notifier.shutdown()
    }
  })

  test("#given a wake and a held receipt of one parent #when they are read for in turn #then neither makes the other look back again", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(12_000)
    const missing = noticeFor(runTask(parent)), held = noticeFor(runTask(parent))
    fixture.deliver(parent, held, 11_900, undefined, false)
    const dispatchedTracker = new ParentWakeDispatchedTracker({ failureRequeueWindowMs: 60_000, onFailureRequeueWindowElapsed: () => {}, onReceiptCheckDue: () => {} })
    const sessionInspector = new ParentWakeSessionInspector({ session: { messages: fixture.messages } }, { directory: tmpdir(), acceptedMessageSkewMs: 100,
      toolCallDeferMaxMs: 5_000, userMessageInProgressWindowMs: 0 })
    const history = new ParentReceiptHistory({ dispatchedTracker, sessionInspector })
    const wake = { promptContext: {}, notifications: [missing], shouldReply: true, retainedReplyReceipts: [receiptFor(parent, missing, fixture.timeOf(11_800))] }
    try {
      dispatchedTracker.trackWake(parent, { promptContext: {}, notifications: [held], shouldReply: true, dispatchedRunPrompt: identifyRunWakePart(parent, held) }, fixture.timeOf(11_900))
      const pages: number[] = []
      for (let turn = 0; turn < 3; turn++) {
        for (const read of [() => history.readForWake(parent, wake), () => history.readForReceipts(parent, false)]) {
          fixture.served.pages = 0
          await read()
          pages.push(fixture.served.pages)
        }
      }
      expect(pages).toEqual([24, 1, 1, 1, 1, 1])
    } finally {
      dispatchedTracker.shutdown()
    }
  })

  describe("a new result beside a notice that needs a far look", () => {
    const deliverable = (parent: string, fixture: ReturnType<typeof longParent>, startedAt: number) => {
      const task = runTask(parent)
      const { recovery } = recoveryFor(parent, fixture)
      const notice = finishedRun(recovery, task, startedAt)
      recovery.close()
      return { task, notice }
    }
    const keysOf = (prompts: readonly Prompt[]) => prompts.flatMap(({ body }) => body.parts.map((part) => part.metadata?.omoParentWake))

    test.each([
      { other: "was sent hours ago and is not found", sentAt: 10_000, ahead: 0, queuedAgain: false },
      { other: "was sent over a day ago", sentAt: 10_000, ahead: 25 * HOUR, queuedAgain: false },
      { other: "waits in the same wake", sentAt: 10_000, ahead: 25 * HOUR, queuedAgain: true },
    ])("#given the other one $other and older pages fail #when the result is flushed #then it is sent after its own range only", async ({ sentAt, ahead, queuedAgain }) => {
      const parent = `ses_${randomUUID()}`
      const fixture = longParent(12_000, { failPage: 7 })
      const old = deliverable(parent, fixture, fixture.timeOf(sentAt)), fresh = deliverable(parent, fixture, fixture.timeOf(11_800))
      const { notifier, prompts } = notifierFor(fixture)
      using clock = movedClock()
      try {
        notifier.restoreReceipt(parent, receiptFor(parent, old.notice, fixture.timeOf(sentAt)))
        clock.ahead = ahead
        if (queuedAgain) notifier.queuePendingParentWake(parent, old.notice, {}, true, 60_000)
        notifier.queuePendingParentWake(parent, fresh.notice, {}, true, 60_000)
        await notifier.flushPendingParentWake(parent)

        expect(keysOf(prompts)).toEqual([identifyRunWakePart(parent, fresh.notice).key])
        expect(fixture.served.pages).toBeLessThan(7)
      } finally {
        notifier.shutdown()
        for (const { task } of [old, fresh]) new TaskRunStore().remove(parent, task.runId)
      }
    })

    test("#given a result is queued while a page is read for an old notice #when it had been delivered on an older page #then it is not sent again", async () => {
      const parent = `ses_${randomUUID()}`
      const fixture = longParent(12_000)
      const old = noticeFor(runTask(parent)), late = deliverable(parent, fixture, fixture.timeOf(8_000))
      fixture.deliver(parent, late.notice, 8_100, undefined, false)
      let queue: (() => void) | undefined
      const { notifier, prompts } = notifierFor(fixture, undefined, { messages: async (request) => {
        queue?.()
        queue = undefined
        return fixture.messages(request)
      } })
      using clock = movedClock()
      try {
        notifier.restoreReceipt(parent, receiptFor(parent, old, fixture.timeOf(10_000)))
        clock.ahead = 25 * HOUR
        notifier.queuePendingParentWake(parent, old, {}, true, 60_000)
        queue = () => notifier.queuePendingParentWake(parent, late.notice, {}, true, 60_000)
        await notifier.flushPendingParentWake(parent)
        expect(queue).toBeUndefined()
        expect(keysOf(prompts)).toEqual([])
        expect(notifier.listUndeliveredWakes().flatMap(({ notifications }) => notifications)).toContain(late.notice)

        await notifier.flushPendingParentWake(parent)
        expect(keysOf(prompts)).not.toContain(identifyRunWakePart(parent, late.notice).key)
      } finally {
        notifier.shutdown()
        new TaskRunStore().remove(parent, late.task.runId)
      }
    })

    test("#given a reminder was stored further back than its notice and its receipt is gone #when the notice is due a reminder #then none is sent, whether older pages fail or not", async () => {
      const parent = `ses_${randomUUID()}`
      const fixture = longParent(12_000)
      const task = runTask(parent), notice = noticeFor(task)
      fixture.deliver(parent, notice, 11_900, undefined, false)
      fixture.history[11_900] = { ...fixture.history[11_900], parts: [{ ...runWakePromptPart(identifyRunWakePart(parent, notice), true), id: "prt_deposit" }] }
      fixture.history[5_000] = { info: { id: id(5_000), role: "user", time: { created: fixture.timeOf(5_000) } },
        parts: [{ ...runWakePromptPart(identifyRunWakePart(parent, notice, recoveryPointerText(task.runId)), false), id: "prt_pointer" }] }
      let failing = true
      const { notifier, prompts } = notifierFor(fixture, undefined, { messages: async (request) =>
        failing && request.query.before !== undefined ? { error: { name: "UnknownError" } } : fixture.messages(request) })
      using clock = movedClock()
      try {
        notifier.restoreReceipt(parent, { ...receiptFor(parent, notice, fixture.timeOf(11_900)), admitOnly: true })
        await notifier.flushPendingParentWake(parent)
        expect(keysOf(prompts)).toEqual([])

        failing = false
        clock.ahead = 11 * 60_000
        fixture.served.pages = 0
        await notifier.flushPendingParentWake(parent)
        expect(fixture.served.pages).toBeGreaterThanOrEqual(24)
        expect(keysOf(prompts)).toEqual([])

        fixture.served.pages = 0
        await notifier.flushPendingParentWake(parent)
        expect(fixture.served.pages).toBeLessThan(4)
      } finally {
        notifier.shutdown()
      }
    })

    test("#given a far look for one receipt fails #when a recent one beside it is owed a reminder #then the reminder is sent", async () => {
      const parent = `ses_${randomUUID()}`
      const fixture = longParent(12_000, { failPage: 5 })
      const missing = noticeFor(runTask(parent)), task = runTask(parent), recent = noticeFor(task)
      fixture.deliver(parent, recent, 11_900, undefined, false)
      fixture.history[11_900] = { ...fixture.history[11_900], parts: [{ ...runWakePromptPart(identifyRunWakePart(parent, recent), true), id: "prt_deposit" }] }
      const { notifier, prompts } = notifierFor(fixture)
      try {
        notifier.restoreReceipt(parent, receiptFor(parent, missing, fixture.timeOf(11_800)))
        notifier.restoreReceipt(parent, { ...receiptFor(parent, recent, fixture.timeOf(11_900)), admitOnly: true })
        await notifier.flushPendingParentWake(parent)

        expect(keysOf(prompts)).toEqual([identifyRunWakePart(parent, recent, recoveryPointerText(task.runId)).key])
      } finally {
        notifier.shutdown()
      }
    })
  })

  test("#given a receipt restored over a day old whose notice was edited on the newest page #when the edit is taken back #then the next check settles it from that page", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(12_000)
    const notice = noticeFor(runTask(parent))
    fixture.deliver(parent, notice, 11_990)
    const original = fixture.history[11_990]
    const part = original?.parts?.[0]
    fixture.history[11_990] = { ...original, parts: [{ ...part, text: part?.text?.replace("completed", "cancelled") }] }
    const { notifier, prompts } = notifierFor(fixture)
    using clock = movedClock()
    try {
      clock.ahead = 25 * HOUR
      notifier.restoreReceipt(parent, receiptFor(parent, notice, fixture.timeOf(11_990)))
      await notifier.flushPendingParentWake(parent)
      expect(notifier.listUndeliveredWakes()[0]?.holdReason).toBe("stored-notice-conflict")

      if (original) fixture.history[11_990] = original
      fixture.served.pages = 0
      await notifier.flushPendingParentWake(parent)
      expect(notifier.hasRunReceipts(parent)).toBe(false)
      expect(fixture.served.pages).toBe(1)
      expect(prompts).toEqual([])
    } finally {
      notifier.shutdown()
    }
  })

  describe("a receipt restored over a day old whose run has a record", () => {
    function restored(change: (parent: string, notice: string, fixture: ReturnType<typeof longParent>) => void) {
      const parent = `ses_${randomUUID()}`
      const fixture = longParent(12_000)
      const task = runTask(parent)
      const { recovery } = recoveryFor(parent, fixture)
      const notice = finishedRun(recovery, task, fixture.timeOf(900))
      recovery.close()
      change(parent, notice, fixture)
      return { parent, fixture, task, notice }
    }

    test("#given it cannot be settled #when it is checked again #then the parent is not read back to the run once more", async () => {
      const { parent, fixture, task, notice } = restored((parent, notice, fixture) => fixture.deliver(parent, notice, 1_000, (text) => text.replace("completed", "cancelled")))
      const { notifier, prompts } = notifierFor(fixture)
      try {
        notifier.restoreReceipt(parent, receiptFor(parent, notice, fixture.timeOf(1_000)))
        await notifier.flushPendingParentWake(parent)
        expect(fixture.served.pages).toBeGreaterThan(20)
        expect(notifier.listUndeliveredWakes()[0]?.holdReason).toBe("stored-notice-conflict")

        fixture.served.pages = 0
        await notifier.flushPendingParentWake(parent)
        expect(fixture.served.pages).toBe(1)
        expect(notifier.listUndeliveredWakes()[0]?.holdReason).toBe("stored-notice-conflict")
        expect(prompts).toEqual([])
      } finally {
        notifier.shutdown()
        new TaskRunStore().remove(parent, task.runId)
      }
    })

    test("#given the record goes while the parent is read back to the run only #when that read ends #then a result stored before it is not listed as lost", async () => {
      const { parent, fixture, task, notice } = restored((parent, notice, fixture) => fixture.deliver(parent, notice, 100))
      const { notifier, prompts } = notifierFor(fixture, undefined, { messages: async (request) => {
        new TaskRunStore().remove(parent, task.runId)
        return fixture.messages(request)
      } })
      try {
        notifier.restoreReceipt(parent, receiptFor(parent, notice, fixture.timeOf(1_000)))
        await notifier.flushPendingParentWake(parent)
        await notifier.flushPendingParentWake(parent)
        expect(prompts).toEqual([])
        expect(notifier.listUndeliveredWakes().flatMap(({ notifications }) => notifications)).toEqual([notice])
      } finally {
        notifier.shutdown()
      }
    })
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

  test("#given a notice stored while a step ran, by times alone #when only a newer message was answered #then it stays owed until a later answer", async () => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(1_000)
    const { notifier, prompts } = notifierFor(fixture, ({ body }) => {
      // All of it lies in the past by the first check.
      const at = fixture.history.length, now = Date.now() - 7_000
      const step = (index: number, parentID: string, from: number, to: number, finish: string, part: object) =>
        ({ info: { id: id(index), role: "assistant", parentID, finish, time: { created: now + from, completed: now + to } }, parts: [{ id: `prt_s${index}`, ...part }] }) as ParentWakeSessionMessage
      fixture.history.push(step(at, id(at - 2), -1_000, 5_000, "tool-calls", { type: "tool", state: { status: "completed" } }),
        { info: { id: id(at + 1), role: "user", time: { created: now } }, parts: body.parts.map((part, index) => ({ ...part, id: `prt_n${index}` })) },
        { info: { id: id(at + 2), role: "user", time: { created: now + 1_000 } }, parts: [{ id: "prt_newer", type: "text", text: "more" }] },
        step(at + 3, id(at + 2), 5_001, 6_000, "stop", { type: "text", text: "done" }))
    })
    const notice = noticeFor(runTask(parent))
    try {
      notifier.queuePendingParentWake(parent, notice, {}, true, 60_000)
      await notifier.flushPendingParentWake(parent)
      await notifier.flushPendingParentWake(parent)
      expect(notifier.listUndeliveredWakes()[0]).toMatchObject({ notifications: [notice], holdReason: "admitted-awaiting-consumption" })

      const at = fixture.history.length, later = Date.now() + 60_000
      fixture.history.push({ info: { id: id(at), role: "user", time: { created: later } }, parts: [{ id: "prt_next", type: "text", text: "and now?" }] },
        { info: { id: id(at + 1), role: "assistant", parentID: id(at), finish: "stop", time: { created: later + 1, completed: later + 2 } }, parts: [{ id: "prt_last", type: "text", text: "done" }] })
      await notifier.flushPendingParentWake(parent)
      expect(notifier.listUndeliveredWakes()).toEqual([])
      expect(prompts).toHaveLength(1)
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
    fixture.history[2_000] = { ...fixture.history[2_000], parts: [{ ...part, text: part.text.replace("completed", "cancelled") }] }
    expect(await read()).toBe("conflicting")
    fixture.history.splice(2_000, 1)
    expect(await read()).toBe("absent")
  })
})

describe("a delivery over a day old that is no background result", () => {
  const LOST_JOB = "<system-reminder>\n[BACKGROUND JOBS LOST]\nOpenCode stopped while a monitor was running.\n</system-reminder>"
  const reminder = (parent: string) => identifyRunWakePart(parent, LOST_JOB, KEYED_FALLBACK_POINTER)
  /** Stores the reminder the way a batch does: hidden, beside a visible list that names it, or beside another text. */
  const inBatch = (fixture: ReturnType<typeof longParent>, parent: string, listed: boolean) => {
    const parts = presentRunWakeParts([{ notice: LOST_JOB, part: reminder(parent) }], false).map((part, index) => ({ ...part, id: `prt_b${index}` }))
    fixture.history[1_000] = { ...fixture.history[1_000], parts: listed ? parts
      : [...parts.filter(({ ignored }) => ignored), { id: "prt_visible", type: "text", text: "Review these background results." }] }
  }
  const compactAt = (fixture: ReturnType<typeof longParent>, at: number) => {
    fixture.history[at] = { info: { id: id(at), role: "user", time: { created: fixture.timeOf(at) } }, parts: [{ id: `prt_c${at}`, type: "compaction" }] }
    fixture.history[at + 1] = { info: { id: id(at + 1), role: "assistant", parentID: id(at), summary: true, finish: "stop",
      time: { created: fixture.timeOf(at + 1), completed: fixture.timeOf(at + 1) + 500 } }, parts: [{ id: `prt_s${at}`, type: "text", text: "summary" }] }
  }

  test.each([
    { stored: "and is still visible", settled: true, change: () => {} },
    { stored: "and was read before a compaction cut it away", settled: true, change: (fixture: ReturnType<typeof longParent>) => compactAt(fixture, 1_100) },
    { stored: "as a hidden reminder that its batch lists", settled: true, hidden: true, change: (fixture: ReturnType<typeof longParent>, parent: string) => inBatch(fixture, parent, true) },
    { stored: "as a hidden reminder whose list is gone from the batch", settled: false, hidden: true, change: (fixture: ReturnType<typeof longParent>, parent: string) => inBatch(fixture, parent, false) },
    { stored: "and was cut away before anything read it", settled: false, change: (fixture: ReturnType<typeof longParent>) => compactAt(fixture, 1_001) },
    { stored: "but was edited since", settled: false, change: (fixture: ReturnType<typeof longParent>) => {
      const part = fixture.history[1_000]?.parts?.[0]
      fixture.history[1_000] = { ...fixture.history[1_000], parts: [{ ...part, text: part?.text?.replace("a monitor", "a command") }] }
    } },
    { stored: "but was removed since", settled: false, change: (fixture: ReturnType<typeof longParent>) => { fixture.history.splice(1_000, 1) } },
  ])("#given it was stored once $stored #when its receipt is checked #then settled is $settled and nothing is sent", async ({ settled, hidden, change }) => {
    const parent = `ses_${randomUUID()}`
    const fixture = longParent(12_000)
    fixture.deliver(parent, LOST_JOB, 1_000)
    change(fixture, parent)
    const { notifier, prompts } = notifierFor(fixture)
    try {
      notifier.restoreReceipt(parent, { notice: LOST_JOB, part: hidden ? reminder(parent) : identifyRunWakePart(parent, LOST_JOB), shouldReply: true, dispatchedAt: fixture.timeOf(1_000) })
      await notifier.flushPendingParentWake(parent)
      expect(notifier.hasRunReceipts(parent)).toBe(!settled)
      expect(prompts).toEqual([])

      fixture.served.pages = 0
      await notifier.flushPendingParentWake(parent)
      expect(fixture.served.pages).toBe(settled ? 0 : 1)
    } finally {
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
