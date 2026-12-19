/// <reference types="bun-types" />
import { afterEach, describe, expect, jest, test } from "bun:test"
import { releaseAllPromptAsyncReservationsForTesting } from "../../hooks/shared/prompt-async-gate"
import { ParentWakeNotifier } from "./parent-wake-notifier"
import { identifyRunWakePart, runWakePromptPart } from "./parent-wake-run-notice"
import type { ParentWakeSessionMessage } from "./parent-wake-session-message"

const realImmediate = setImmediate
const drain = () => new Promise<void>((resolve) => realImmediate(resolve))
const PARENT = "ses_parent_cadence"
const RUN_NOTICE = "<system-reminder>\n[BACKGROUND TASK COMPLETED]\n<run-id>6fef89d4-8bb2-4e7e-81d8-4217d7d3ee33</run-id>\n</system-reminder>"
const OTHER_NOTICE = "<system-reminder>\n[BACKGROUND TASK COMPLETED]\n<run-id>0c7d2b1e-3c55-4a8f-9d55-0b1f4ee2a9a1</run-id>\n</system-reminder>"
const MINUTE = 60_000

afterEach(() => {
  jest.useRealTimers()
  releaseAllPromptAsyncReservationsForTesting()
})

/**
 * An idle parent with one owed background result, counting every status and history request the wake makes. The
 * parent's last turn ends in a tool that never finished, the state m4max's idle tabs held wakes in for days.
 */
function idleParent(options: { readonly busy?: boolean; readonly staleTool?: boolean } = {}) {
  jest.useFakeTimers()
  const t0 = Date.now()
  const history: ParentWakeSessionMessage[] = [
    { info: { id: "msg_a", role: "user", time: { created: t0 - 120_000 } }, parts: [{ id: "prt_a", type: "text", text: "go" }] },
    { info: { id: "msg_b", role: "assistant", parentID: "msg_a", finish: "stop", time: { created: t0 - 110_000, completed: t0 - 100_000 } },
      parts: [{ id: "prt_b", type: "text", text: "ok" }] },
    ...(options.staleTool === false ? [] : [{ info: { id: "msg_t", role: "assistant", parentID: "msg_a", time: { created: t0 - 80_000 } },
      parts: [{ id: "prt_t", type: "tool", state: { status: "running", time: { start: t0 - 80_000 } } }] }]),
  ]
  const counts = { status: 0, messages: 0, prompts: 0 }
  let busy = options.busy === true
  const client = { session: {
    status: async () => {
      counts.status++
      return { data: busy ? { [PARENT]: { type: "busy" } } : {} }
    },
    messages: async ({ query }: { query: { limit?: number } }) => {
      counts.messages++
      return { data: history.slice(-(query.limit ?? history.length)), response: { headers: new Headers() } }
    },
    promptAsync: async ({ body }: { body: { parts: { type: string; text?: string }[] } }) => {
      counts.prompts++
      history.push({ info: { id: `msg_p${counts.prompts}`, role: "user", time: { created: Date.now() } },
        parts: body.parts.map((part, index) => ({ ...part, id: `prt_p${counts.prompts}_${index}` })) })
      return { data: {} }
    },
  } }
  const notifier = new ParentWakeNotifier(
    { client, directory: "/tmp/test-omo", enqueueNotificationForParent: async (_sessionID, operation) => { await operation() } },
    { pendingRetryMs: 1_000, acceptedMessageSkewMs: 100, toolCallDeferMaxMs: 5_000, failureRequeueWindowMs: 5_000,
      userMessageInProgressWindowMs: 2_000, parentSessionActivityInProgressWindowMs: 5_000 },
  )
  const advance = async (ms: number) => {
    for (let elapsed = 0; elapsed < ms; elapsed += 50) {
      jest.advanceTimersByTime(50)
      await drain()
      await drain()
    }
  }
  const snapshot = () => ({ ...counts })
  const owed = () => notifier.listUndeliveredWakes().map((wake) => [wake.notifications, wake.holdReason])
  // The parent's turn that was cut off finishes, as a missed or delivered idle event would report.
  const finishTool = () => {
    const tool = history.find((row) => row.info?.id === "msg_t")
    if (tool?.info) history.splice(history.indexOf(tool), 1, { info: { ...tool.info, finish: "stop", time: { created: t0 - 80_000, completed: Date.now() } },
      parts: [{ id: "prt_t", type: "tool", state: { status: "completed", time: { start: t0 - 80_000, end: Date.now() } } }] })
  }
  return { notifier, history, counts, advance, snapshot, owed, finishTool, setBusy: (value: boolean) => { busy = value }, t0 }
}

/** The parent was active when the result arrived, so the wake was admitted without a reply and is owed a turn. */
async function heldAwaitingConsumption(options: { readonly staleTool?: boolean } = {}) {
  const parent = idleParent(options)
  parent.notifier.recordParentSessionActivity(PARENT)
  parent.notifier.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 0)
  await parent.advance(10_000)
  expect(parent.counts.prompts).toBe(1)
  expect(parent.owed()).toEqual([[[RUN_NOTICE], "admitted-awaiting-consumption"]])
  return parent
}

describe("parent wake retry cadence on an unchanged hold", () => {
  test("#given a wake held for an idle parent #when ten minutes pass unchanged #then it checks a few times a minute, not every second, and stays owed", async () => {
    const parent = await heldAwaitingConsumption()
    try {
      const before = parent.snapshot()
      await parent.advance(10 * MINUTE)

      // Before the back-off: 1,044 status and 519 history requests over these ten minutes.
      expect(parent.counts.status - before.status).toBeLessThanOrEqual(50)
      expect(parent.counts.messages - before.messages).toBeLessThanOrEqual(30)
      expect(parent.counts.prompts).toBe(1)
      expect(parent.owed()).toEqual([[[RUN_NOTICE], "admitted-awaiting-consumption"]])
    } finally {
      parent.notifier.shutdown()
    }
  }, 120_000)

  test("#given a held wake well into its back-off #when the parent's idle flush runs after its turn finished #then the wake is sent at once, exactly once", async () => {
    const parent = await heldAwaitingConsumption()
    try {
      await parent.advance(5 * MINUTE)
      parent.finishTool()
      const flush = parent.notifier.flushPendingParentWake(PARENT)
      await parent.advance(1_000)
      await flush

      expect(parent.counts.prompts).toBe(2)
      const settled = parent.snapshot()
      await parent.advance(5 * MINUTE)
      expect(parent.counts.prompts).toBe(2)
      expect(parent.notifier.getPendingParentWakes().has(PARENT)).toBe(false)
      expect(parent.counts.status - settled.status).toBeLessThanOrEqual(2)
    } finally {
      parent.notifier.shutdown()
    }
  }, 120_000)

  test("#given a held wake well into its back-off #when the parent's turn finishes and its idle event is missed #then the fallback sends it within 30 s, exactly once", async () => {
    const parent = await heldAwaitingConsumption()
    try {
      await parent.advance(5 * MINUTE)
      parent.finishTool()
      await parent.advance(31_000)

      expect(parent.counts.prompts).toBe(2)
      await parent.advance(5 * MINUTE)
      expect(parent.counts.prompts).toBe(2)
      expect(parent.notifier.getPendingParentWakes().has(PARENT)).toBe(false)
    } finally {
      parent.notifier.shutdown()
    }
  }, 120_000)

  test("#given a held wake well into its back-off #when another result is queued for the parent #then it is checked within the default second", async () => {
    const parent = await heldAwaitingConsumption()
    try {
      await parent.advance(5 * MINUTE)
      const before = parent.snapshot()
      parent.notifier.queuePendingParentWake(PARENT, OTHER_NOTICE, {}, true)
      await parent.advance(1_500)

      expect(parent.counts.status).toBeGreaterThan(before.status)
      expect(parent.owed()[0]?.[0]).toEqual([RUN_NOTICE, OTHER_NOTICE])
    } finally {
      parent.notifier.shutdown()
    }
  }, 120_000)

  test("#given a parent that stays busy #when a reply wake waits #then it is still forced in at the busy ceiling, not after a back-off", async () => {
    const parent = idleParent({ busy: true, staleTool: false })
    try {
      parent.notifier.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 0)
      await parent.advance(59_000)
      expect(parent.counts.prompts).toBe(0)
      await parent.advance(2_500)
      expect(parent.counts.prompts).toBe(1)
    } finally {
      parent.notifier.shutdown()
    }
  }, 120_000)
})

describe("receipt check cadence on an unchanged receipt", () => {
  test("#given a restored receipt whose prompt never appears #when ten minutes pass #then its history is checked a few times a minute, not every 5 s, and stays owed", async () => {
    const parent = idleParent({ staleTool: false })
    const part = identifyRunWakePart(PARENT, RUN_NOTICE)
    parent.history.push({ info: { id: "msg_r", role: "user", time: { created: parent.t0 - 90_000 } },
      parts: [{ ...runWakePromptPart(part, true), id: "prt_r" }] })
    try {
      parent.notifier.restoreReceipt(PARENT, { notice: RUN_NOTICE, part, shouldReply: true, admitOnly: true, dispatchedAt: parent.t0 - 90_000 })
      parent.notifier.schedulePendingParentWakeFlush(PARENT, 0)
      await parent.advance(10_000)
      const before = parent.snapshot()
      const owed = parent.owed()
      await parent.advance(10 * MINUTE)

      // Before the back-off: 120 history reads over these ten minutes.
      expect(parent.counts.messages - before.messages).toBeLessThanOrEqual(25)
      expect(parent.counts.prompts).toBe(before.prompts)
      expect(parent.owed()).toEqual(owed)
    } finally {
      parent.notifier.shutdown()
    }
  }, 120_000)

  test("#given receipt checks backed off #when the dispatched prompt's answer lands #then the next check settles it and checks stop", async () => {
    const parent = idleParent({ staleTool: false })
    const part = identifyRunWakePart(PARENT, RUN_NOTICE)
    parent.history.push({ info: { id: "msg_r", role: "user", time: { created: parent.t0 - 90_000 } },
      parts: [{ ...runWakePromptPart(part, true), id: "prt_r" }] })
    try {
      parent.notifier.restoreReceipt(PARENT, { notice: RUN_NOTICE, part, shouldReply: true, admitOnly: true, dispatchedAt: parent.t0 - 90_000 })
      parent.notifier.schedulePendingParentWakeFlush(PARENT, 0)
      await parent.advance(5 * MINUTE)
      const sent = parent.history.findLast((row) => row.info?.id?.startsWith("msg_p"))
      parent.history.push({ info: { id: "msg_answer", role: "assistant", parentID: sent?.info?.id, finish: "stop",
        time: { created: Date.now(), completed: Date.now() } }, parts: [{ id: "prt_answer", type: "text", text: "Handled" }] })
      await parent.advance(31_000)

      expect(parent.owed()).toEqual([])
      const settled = parent.snapshot()
      await parent.advance(5 * MINUTE)
      expect(parent.snapshot()).toEqual(settled)
    } finally {
      parent.notifier.shutdown()
    }
  }, 120_000)
})
