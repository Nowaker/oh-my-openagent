import { afterEach, expect, jest, test } from "bun:test"
import { tmpdir } from "node:os"
import { releaseAllPromptAsyncReservationsForTesting } from "../../shared/prompt-async-gate"
import { buildBackgroundTaskNotificationText } from "./background-task-notification-template"
import { ParentWakeNotifier } from "./parent-wake-notifier"
import type { ParentWakeSessionMessage } from "./parent-wake-session-message"

const PARENT = "ses_parent_silent"
const OTHER_RUN = "0c7d2b1e-3c55-4a8f-9d55-0b1f4ee2a9a1"
const WAKING_RUN = "6fef89d4-8bb2-4e7e-81d8-4217d7d3ee33"
/** The text of a notice names the task, never the run. */
const taskOf = (runId: string) => `bg_${runId.slice(0, 4)}`
const noticeOf = (runId: string) => buildBackgroundTaskNotificationText({ task: { id: taskOf(runId), runId, description: "Read", status: "completed" },
  duration: "1s", statusText: "COMPLETED", allComplete: true, remainingCount: 0 })
const realImmediate = setImmediate

afterEach(() => {
  jest.useRealTimers()
  releaseAllPromptAsyncReservationsForTesting()
})

/** An idle parent whose every reply fails at once, as when the provider is down. */
function parentWithFailingReplies() {
  jest.useFakeTimers()
  const history: ParentWakeSessionMessage[] = []
  const sent: { readonly noReply: boolean; readonly text: string }[] = []
  const notifier = new ParentWakeNotifier(
    { client: { session: {
      status: async () => ({ data: {} }),
      messages: async () => ({ data: history, response: { headers: new Headers() } }),
      promptAsync: async ({ body }) => {
        const id = `msg_${sent.length}`
        sent.push({ noReply: body.noReply === true, text: body.parts.map(({ text }) => text).join("\n") })
        history.push({ info: { id, role: "user", time: { created: Date.now() } }, parts: body.parts.map((part, index) => ({ ...part, id: `prt_${id}_${index}` })) })
        if (body.noReply !== true) {
          history.push({ info: { id: `${id}_reply`, role: "assistant", parentID: id, error: { name: "APIError" }, time: { created: Date.now(), completed: Date.now() } }, parts: [] })
        }
        return { data: {} }
      },
    } }, directory: tmpdir(), enqueueNotificationForParent: async (_sessionID, operation) => { await operation() } },
    { pendingRetryMs: 1_000, acceptedMessageSkewMs: 100, toolCallDeferMaxMs: 5_000, failureRequeueWindowMs: 5_000, userMessageInProgressWindowMs: 0 })
  const advance = async (ms: number) => {
    for (let elapsed = 0; elapsed < ms; elapsed += 500) {
      jest.advanceTimersByTime(500)
      for (let turn = 0; turn < 3; turn++) await new Promise<void>((resolve) => realImmediate(resolve))
    }
  }
  return { notifier, sent, advance }
}

test("a notice queued without a reply gets no reminder although it was sent together with one that wants a reply", async () => {
  const { notifier, sent, advance } = parentWithFailingReplies()
  try {
    notifier.queuePendingParentWake(PARENT, noticeOf(WAKING_RUN), {}, true, 100)
    notifier.queuePendingParentWake(PARENT, noticeOf(OTHER_RUN), {}, false, 100)
    await advance(10_000)
    expect(sent).toHaveLength(1)
    expect(sent[0]?.text).toContain(taskOf(OTHER_RUN))

    await advance(5 * 60_000)
    const reminders = sent.slice(1)
    expect(reminders.length).toBeGreaterThan(0)
    expect(reminders.filter(({ text }) => text.includes(taskOf(OTHER_RUN)))).toEqual([])
    expect(notifier.listUndeliveredWakes().flatMap(({ notifications }) => notifications)).toEqual([noticeOf(WAKING_RUN)])
  } finally {
    notifier.shutdown()
  }
})

test("a new notice is sent at once while another waits out the back-off after its failed replies", async () => {
  const { notifier, sent, advance } = parentWithFailingReplies()
  try {
    notifier.queuePendingParentWake(PARENT, noticeOf(WAKING_RUN), {}, true, 100)
    await advance(200_000)
    const before = sent.length

    // The next reminder of the first notice is minutes away.
    notifier.queuePendingParentWake(PARENT, noticeOf(OTHER_RUN), {}, true, 100)
    await advance(5_000)
    expect(sent.slice(before).map(({ noReply, text }) => [noReply, text.includes(taskOf(OTHER_RUN)), text.includes(taskOf(WAKING_RUN))])).toEqual([[false, true, false]])
  } finally {
    notifier.shutdown()
  }
})

test("a notice queued without a reply starts no turn when the one waiting with it is held", async () => {
  const { notifier, sent, advance } = parentWithFailingReplies()
  try {
    notifier.queuePendingParentWake(PARENT, noticeOf(WAKING_RUN), {}, true, 100)
    await advance(10_000)
    expect(sent).toHaveLength(1)

    // The first notice now waits out the back-off after its failed reply.
    notifier.queuePendingParentWake(PARENT, noticeOf(OTHER_RUN), {}, false, 100)
    await advance(20_000)
    expect(sent.slice(1).map(({ noReply, text }) => [noReply, text.includes(taskOf(OTHER_RUN))])).toEqual([[true, true]])
  } finally {
    notifier.shutdown()
  }
})
