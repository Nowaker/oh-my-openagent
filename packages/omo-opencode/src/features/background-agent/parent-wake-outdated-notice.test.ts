/// <reference types="bun-types" />
import { afterEach, describe, expect, test } from "bun:test"
import { releaseAllPromptAsyncReservationsForTesting } from "../../hooks/shared/prompt-async-gate"
import { ParentWakeNotifier } from "./parent-wake-notifier"

type Session = ConstructorParameters<typeof ParentWakeNotifier>[0]["client"]["session"]

const PARENT = "ses_parent_outdated"
const SILENT = "<system-reminder>\n[BACKGROUND TASK SILENT]\n</system-reminder>"
const RESUMED = "<system-reminder>\n[BACKGROUND TASK RESUMED]\n</system-reminder>"

afterEach(() => {
  releaseAllPromptAsyncReservationsForTesting()
})

function createNotifier(isOutdatedNotice: (notice: string) => boolean, parentStatus = "idle") {
  const sent: string[] = []
  const send: Session["promptAsync"] = async (input) => {
    sent.push(JSON.stringify(input))
    return { data: {} }
  }
  const notifier = new ParentWakeNotifier(
    {
      client: {
        session: {
          messages: async () => ({
            data: [{ info: { role: "assistant", finish: "stop", time: { created: Date.now() - 10_000 } } }],
          }),
          status: async () => ({ data: { [PARENT]: { type: parentStatus } } }),
          promptAsync: send,
        },
      },
      directory: "/tmp/test-omo",
      enqueueNotificationForParent: async (_sessionID, operation) => {
        await operation()
      },
      isOutdatedNotice,
    },
    {
      pendingRetryMs: 1_000,
      acceptedMessageSkewMs: 100,
      toolCallDeferMaxMs: 5_000,
      failureRequeueWindowMs: 60_000,
      userMessageInProgressWindowMs: 0,
      parentSessionActivityInProgressWindowMs: 1_000,
    },
  )
  return { notifier, sent }
}

describe("a notice that no longer holds when its parent can take it", () => {
  test("alone, it is dropped and starts no turn", async () => {
    const { notifier, sent } = createNotifier((notice) => notice === SILENT)
    notifier.queuePendingParentWake(PARENT, SILENT, {}, true, 60_000)
    notifier.clearPendingParentWakeTimer(PARENT)
    await notifier.flushPendingParentWake(PARENT)
    expect(sent).toEqual([])
    expect(notifier.listUndeliveredWakes()).toEqual([])
  })

  test("alone, it isn't held back for a busy parent either", async () => {
    const { notifier, sent } = createNotifier((notice) => notice === SILENT, "busy")
    notifier.queuePendingParentWake(PARENT, SILENT, {}, true, 60_000)
    await notifier.flushPendingParentWake(PARENT)
    expect(sent).toEqual([])
    expect(notifier.listUndeliveredWakes()).toEqual([])
    expect(notifier.getPendingParentWakeTimers().has(PARENT)).toBe(false)
  })

  test("beside a notice queued without a reply, that one is sent without a reply", async () => {
    const { notifier, sent } = createNotifier((notice) => notice === SILENT)
    notifier.queuePendingParentWake(PARENT, RESUMED, {}, false, 60_000)
    notifier.queuePendingParentWake(PARENT, SILENT, {}, true, 60_000)
    notifier.clearPendingParentWakeTimer(PARENT)
    await notifier.flushPendingParentWake(PARENT)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain("TASK RESUMED")
    expect(sent[0]).not.toContain("TASK SILENT")
    expect(sent[0]).toContain('"noReply":true')
  })

  test("one that still holds is sent", async () => {
    const { notifier, sent } = createNotifier(() => false)
    notifier.queuePendingParentWake(PARENT, SILENT, {}, true, 60_000)
    notifier.clearPendingParentWakeTimer(PARENT)
    await notifier.flushPendingParentWake(PARENT)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain("TASK SILENT")
  })
})
