import { tmpdir } from "node:os"
import { afterEach, describe, expect, test } from "bun:test"
import type { PluginInput } from "@opencode-ai/plugin"
import { awaitWithinTestBudget } from "../../../../../test-support/test-deadline"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { BackgroundManager } from "./manager"
import type { BackgroundTask } from "./types"

const LATE = "the cancel took effect after all"
const managers: BackgroundManager[] = []
afterEach(() => {
  while (managers.length > 0) managers.pop()?.shutdown()
})

/** A running child whose first abort is answered when the test says so, after the manager's timeout. */
async function cancelWithSlowAbort() {
  const abort = Promise.withResolvers<unknown>()
  let aborts = 0
  const directory = tmpdir()
  const pluginContext = unsafeTestValue<PluginInput>({
    directory,
    worktree: directory,
    client: {
      session: {
        abort: () => (aborts++ === 0 ? abort.promise : Promise.resolve({})),
        get: async () => ({ data: { id: "ses_child", directory } }),
        messages: async () => ({ data: [] }),
        todo: async () => ({ data: [] }),
        prompt: async () => ({}),
        promptAsync: async () => ({}),
      },
    },
  })
  const manager = new BackgroundManager({ pluginContext, enableParentSessionNotifications: true })
  managers.push(manager)
  Reflect.set(manager, "abortTimeoutMs", 1)
  const notices: string[] = []
  const noticed = Promise.withResolvers<void>()
  manager["queuePendingParentWake"] = (_parent: string, notification: string) => {
    notices.push(notification)
    noticed.resolve()
  }
  const task: BackgroundTask = {
    id: "bg_child",
    runId: "run_1",
    sessionId: "ses_child",
    parentSessionId: "ses_parent",
    parentMessageId: "msg_parent",
    description: "slow child",
    prompt: "work",
    agent: "explore",
    status: "running",
    startedAt: new Date(Date.now() - 60_000),
    progress: { toolCalls: 0, lastUpdate: new Date() },
  }
  manager["tasks"].set(task.id, task)
  const recorded: string[] = []
  const cancelled = await manager.cancelTask(task.id, {
    source: "background_cancel",
    skipNotification: true,
    lateNotice: LATE,
    onCancelled: () => recorded.push(task.status),
  })
  expect([cancelled, task.status, recorded]).toEqual([false, "running", []])
  const pending = manager["lateCancels"].get(task)
  if (!pending) throw new Error("no cancel is waiting for its abort")
  return {
    manager,
    task,
    notices,
    recorded,
    firstNotice: () => awaitWithinTestBudget(noticed.promise, "the parent's notice"),
    answer: async (response: unknown) => {
      abort.resolve(response)
      await awaitWithinTestBudget(pending, "the late abort's answer")
    },
  }
}

describe("a cancel whose abort is answered after the timeout", () => {
  test("takes effect, and the parent gets one notice that says so", async () => {
    const child = await cancelWithSlowAbort()
    await child.answer({})
    await child.firstNotice()
    expect([child.task.status, child.recorded, child.notices.length]).toEqual(["cancelled", ["cancelled"], 1])
    expect(child.notices[0]).toContain("[BACKGROUND TASK CANCELLED]")
    expect(child.notices[0]).toContain(LATE)
    expect(child.manager["lateCancels"].size).toBe(0)
  })

  test("takes no effect when the abort failed", async () => {
    const child = await cancelWithSlowAbort()
    await child.answer({ error: { message: "still active" } })
    expect([child.task.status, child.recorded, child.notices]).toEqual(["running", [], []])
  })

  test.each<[string, (manager: BackgroundManager, task: BackgroundTask) => void]>([
    ["was resumed", (_manager, task) => void (task.runId = "run_2")],
    [
      "got a new prompt",
      (manager) =>
        manager.handleEvent({
          type: "message.updated",
          properties: { info: { id: "msg_new", sessionID: "ses_child", role: "user", time: { created: Date.now() } } },
        }),
    ],
  ])("takes no effect when the child %s in between", async (_name, change) => {
    const child = await cancelWithSlowAbort()
    change(child.manager, child.task)
    await child.answer({})
    expect([child.task.status, child.recorded, child.notices]).toEqual(["running", [], []])
  })

  test("is the only notice when the aborted turn looks finished before the abort is answered", async () => {
    const child = await cancelWithSlowAbort()
    Reflect.set(child.manager, "abortTimeoutMs", 60_000)
    const completing = child.manager["tryCompleteTask"](child.task, "session.idle event")
    child.manager.handleEvent({
      type: "session.error",
      properties: { sessionID: "ses_child", error: { name: "MessageAbortedError", data: { message: "Aborted" } } },
    })
    expect(child.task.status).toBe("running")
    await child.answer({})
    expect(await completing).toBe(false)
    await child.firstNotice()
    expect([child.task.status, child.notices.length]).toEqual(["cancelled", 1])
  })

  test("does not keep a child that finished from being reported when the abort is never answered", async () => {
    const child = await cancelWithSlowAbort()
    expect(await child.manager["tryCompleteTask"](child.task, "session.idle event")).toBe(true)
    await child.firstNotice()
    expect([child.task.status, child.notices.length]).toEqual(["completed", 1])
    await child.answer({})
    expect([child.task.status, child.recorded, child.notices.length]).toEqual(["completed", [], 1])
  })
})
