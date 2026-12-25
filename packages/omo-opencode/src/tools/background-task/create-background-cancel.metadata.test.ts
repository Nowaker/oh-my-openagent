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
) {
  const manager = unsafeTestValue<BackgroundManager>({
    getTask: (id: string) => tasks.find((task) => task.id === id),
    getAllDescendantTasks: () => tasks,
    cancelTask: async (id: string) => {
      const task = tasks.find((candidate) => candidate.id === id)
      if (!task || !cancelTask(task)) return false
      task.status = "cancelled"
      return true
    },
  })
  const context = unsafeTestValue<ToolContext>({ sessionID: "ses_main", callID: "call_1", metadata: () => {} })
  const output = await createBackgroundCancel(manager, unsafeTestValue<BackgroundCancelClient>({})).execute(
    args,
    context,
  )
  return { output, metadata: consumeToolMetadata("ses_main", "call_1")?.metadata }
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

  test("records nothing when nothing was cancelled", async () => {
    const { metadata } = await cancel({ taskId: "bg_1" }, [createTask({})], () => false)
    expect(metadata).toBeUndefined()
  })
})
