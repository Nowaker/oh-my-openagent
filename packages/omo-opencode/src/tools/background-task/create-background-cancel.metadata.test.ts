/// <reference types="bun-types" />

import { beforeEach, describe, expect, test } from "bun:test"
import type { ToolContext } from "@opencode-ai/plugin/tool"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import type { BackgroundManager, BackgroundTask } from "../../features/background-agent"
import { clearPendingStore, consumeToolMetadata } from "../../features/tool-metadata-store"
import type { BackgroundCancelClient } from "./clients"
import { createBackgroundCancel } from "./create-background-cancel"

function createTask(overrides: Partial<BackgroundTask>): BackgroundTask {
  return {
    id: "bg_1",
    sessionId: "ses_1",
    parentSessionId: "ses_main",
    parentMessageId: "msg_1",
    description: "background task",
    prompt: "do work",
    agent: "test-agent",
    status: "running",
    ...overrides,
  }
}

/** Runs the tool against tasks that change status when cancelled, as the real manager's do. */
async function cancel(
  args: { taskId?: string; all?: boolean },
  tasks: BackgroundTask[],
  cancelTask: (task: BackgroundTask) => boolean = () => true,
  onRecord: (abort: AbortController) => void = () => {},
  failCleanup = false,
) {
  const abort = new AbortController()
  // What OpenCode has stored in the running call: it refuses updates once the call is aborted.
  const live: unknown[] = []
  const aborted: string[] = []
  const manager = unsafeTestValue<BackgroundManager>({
    getTask: (id: string) => tasks.find((task) => task.id === id),
    getAllDescendantTasks: () => tasks,
    cancelTask: async (id: string, options: { abortSession: boolean; onCancelled: () => void }) => {
      const task = tasks.find((candidate) => candidate.id === id)
      if (!task || !cancelTask(task)) return false
      if (options.abortSession) aborted.push(id)
      task.status = "cancelled"
      options.onCancelled()
      if (failCleanup) throw new Error("ledger is read-only")
      return true
    },
  })
  const context = unsafeTestValue<ToolContext>({
    sessionID: "ses_main",
    callID: "call_1",
    abort: abort.signal,
    metadata: (update: { metadata: unknown }) => {
      if (abort.signal.aborted) return
      live.push(update.metadata)
      onRecord(abort)
    },
  })
  const output = await createBackgroundCancel(manager, unsafeTestValue<BackgroundCancelClient>({})).execute(
    args,
    context,
  )
  return { output, metadata: consumeToolMetadata("ses_main", "call_1")?.metadata, live, aborted }
}

describe("background_cancel metadata", () => {
  beforeEach(clearPendingStore)

  test("records one running task with its status before the cancel", async () => {
    const { metadata } = await cancel({ taskId: "bg_1" }, [createTask({})])
    expect(metadata).toEqual({
      cancelledTasks: [{ backgroundTaskId: "bg_1", sessionId: "ses_1", statusBefore: "running" }],
    })
  })

  test("records the session a queued continuation would have continued", async () => {
    const { output, metadata } = await cancel({ taskId: "bg_1" }, [
      createTask({ status: "pending", pendingResume: {} }),
    ])
    expect(output).toStartWith("Pending task cancelled successfully\n")
    expect(metadata).toEqual({
      cancelledTasks: [{ backgroundTaskId: "bg_1", sessionId: "ses_1", statusBefore: "pending" }],
    })
  })

  test("records every task of all=true that was cancelled, and no other", async () => {
    const tasks = [
      createTask({ id: "bg_1" }),
      createTask({ id: "bg_2", sessionId: undefined, status: "pending" }),
      createTask({ id: "bg_refused", sessionId: "ses_3" }),
      createTask({ id: "bg_done", sessionId: "ses_4", status: "completed" }),
    ]
    const { metadata } = await cancel({ all: true }, tasks, (task) => task.id !== "bg_refused")
    expect(metadata).toEqual({
      cancelledTasks: [
        { backgroundTaskId: "bg_1", sessionId: "ses_1", statusBefore: "running" },
        { backgroundTaskId: "bg_2", statusBefore: "pending" },
      ],
    })
  })

  test("keeps the tasks already cancelled when a later one fails", async () => {
    const { output, metadata } = await cancel(
      { all: true },
      [createTask({}), createTask({ id: "bg_2", sessionId: "ses_2" })],
      (task) => {
        if (task.id === "bg_2") throw new Error("lost the connection")
        return true
      },
    )
    expect(output).toContain("lost the connection")
    expect(metadata).toEqual({
      cancelledTasks: [{ backgroundTaskId: "bg_1", sessionId: "ses_1", statusBefore: "running" }],
    })
  })

  test("records a queued task that got its slot from an earlier cancel as running", async () => {
    const queued = createTask({ id: "bg_2", sessionId: undefined, status: "pending" })
    const { output, live, aborted } = await cancel({ all: true }, [createTask({}), queued], (task) => {
      if (task.id === "bg_1") Object.assign(queued, { status: "running", sessionId: "ses_2" })
      return true
    })
    const first = { backgroundTaskId: "bg_1", sessionId: "ses_1", statusBefore: "running" }
    expect(live).toEqual([
      { cancelledTasks: [first] },
      { cancelledTasks: [first, { backgroundTaskId: "bg_2", sessionId: "ses_2", statusBefore: "running" }] },
    ])
    expect(aborted).toEqual(["bg_1", "bg_2"])
    expect(output).toContain("| `bg_2` | background task | running | `ses_2` |")
  })

  test("keeps the record of the first cancel when the call is aborted after it, and cancels no more", async () => {
    const tasks = [createTask({}), createTask({ id: "bg_2", sessionId: "ses_2" })]
    const { live } = await cancel({ all: true }, tasks, undefined, (abort) => abort.abort())
    expect(live).toEqual([
      { cancelledTasks: [{ backgroundTaskId: "bg_1", sessionId: "ses_1", statusBefore: "running" }] },
    ])
    expect(tasks.map((task) => task.status)).toEqual(["cancelled", "running"])
  })

  test("records a task whose cancel took effect although the cleanup after it failed", async () => {
    const { output, live } = await cancel({ taskId: "bg_1" }, [createTask({})], undefined, undefined, true)
    expect(output).toContain("ledger is read-only")
    expect(live).toEqual([
      { cancelledTasks: [{ backgroundTaskId: "bg_1", sessionId: "ses_1", statusBefore: "running" }] },
    ])
  })

  test("records nothing when nothing was cancelled", async () => {
    const { metadata } = await cancel({ taskId: "bg_1" }, [createTask({})], () => false)
    expect(metadata).toBeUndefined()
  })
})
