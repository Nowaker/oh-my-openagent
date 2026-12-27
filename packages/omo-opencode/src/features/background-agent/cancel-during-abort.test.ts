/// <reference types="bun-types" />

import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { tmpdir } from "node:os"
import type { PluginInput } from "@opencode-ai/plugin"
import { MIN_IDLE_TIME_MS } from "./constants"
import { BackgroundManager } from "./manager"
import type { BackgroundTask } from "./types"

/** `abortWithTimeout`'s own limit. */
const ABORT_LIMIT_MS = 10_000
const TERMINAL_ERROR = "missing api key"
const managers: BackgroundManager[] = []

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.shutdown()
})

/** One event-loop turn drains the prompt gate's microtasks without a timed sleep. */
const settlePrompts = () => new Promise<void>((resolve) => setImmediate(resolve))

/**
 * A busy child with a finished answer, gone from the status list as soon as its first abort has begun, which `abort`
 * answers. `statusGate` holds back reads of the status list once a test has set it.
 */
function cancelRig() {
  const abort = Promise.withResolvers<unknown>()
  const child: { busy: boolean; aborts: number; statusGate?: Promise<void> } = { busy: true, aborts: 0 }
  const childPrompts: string[] = []
  const parentPrompts: string[] = []
  const parentPrompted = Promise.withResolvers<void>()
  const client = {
    session: {
      status: async () => {
        await child.statusGate
        return { data: child.busy ? { "ses-child": { type: "busy" } } : {} }
      },
      get: async () => ({ data: { id: "ses-child", directory: tmpdir() } }),
      prompt: async () => ({}),
      promptAsync: async ({ path, body }: { path: { id: string }; body: { parts: Array<{ text?: string }> } }) => {
        const text = body.parts.map((part) => part.text ?? "").join("\n")
        if (path.id !== "ses-parent") childPrompts.push(text)
        else {
          parentPrompts.push(text)
          parentPrompted.resolve()
        }
        return {}
      },
      abort: () => {
        child.busy = false
        child.aborts += 1
        return child.aborts === 1 ? abort.promise : Promise.resolve({ data: true })
      },
      todo: async () => ({ data: [] }),
      messages: async ({ path }: { path: { id: string } }) => {
        if (path.id === "ses-parent") return { data: [] }
        return {
          data: [
            { info: { id: "msg_1", role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "look" }] },
            {
              info: { id: "msg_2", role: "assistant", parentID: "msg_1", finish: "stop", time: { created: 2, completed: 3 } },
              parts: [{ type: "text", text: "half an answer" }],
            },
          ],
        }
      },
    },
  }
  const directory = tmpdir()
  const manager = new BackgroundManager({
    pluginContext: {
      project: { id: "test-project", worktree: directory, time: { created: Date.now() } } as PluginInput["project"],
      directory,
      worktree: directory,
      serverUrl: new URL("http://localhost:4096"),
      $: {} as PluginInput["$"],
      client: client as unknown as PluginInput["client"],
    },
    config: undefined,
  })
  managers.push(manager)
  const task: BackgroundTask = {
    id: "bg_child",
    sessionId: "ses-child",
    parentSessionId: "ses-parent",
    parentMessageId: "msg-parent",
    description: "test task",
    prompt: "test",
    agent: "explore",
    status: "running",
    startedAt: new Date(Date.now() - 2 * MIN_IDLE_TIME_MS),
    progress: { toolCalls: 0, lastUpdate: new Date() },
  }
  manager["tasks"].set(task.id, task)
  const notices: string[] = []
  const enqueueTaskNotice = manager["enqueueTaskNotice"].bind(manager)
  manager["enqueueTaskNotice"] = (notified, ...rest) => {
    notices.push(notified.status)
    return enqueueTaskNotice(notified, ...rest)
  }
  const poll = async (times: number) => {
    for (let index = 0; index < times; index++) await manager["pollRunningTasks"]()
  }
  return { manager, task, notices, abort, poll, child, childPrompts, parentPrompts, parentPrompted: parentPrompted.promise }
}

function handleTerminalError(manager: BackgroundManager, task: BackgroundTask): Promise<void> {
  return manager["handleSessionErrorEvent"]({
    event: { type: "session.error", properties: { sessionID: task.sessionId } },
    task,
    errorInfo: { name: "ProviderAuthError", message: TERMINAL_ERROR },
    errorName: "ProviderAuthError",
    errorMessage: TERMINAL_ERROR,
  })
}

describe("BackgroundManager.cancelTask while the abort is under way", () => {
  test("#given a cancel whose abort is not answered yet #when the poll finds the child gone #then the task ends as cancelled, with one notice", async () => {
    const { manager, task, notices, abort, poll } = cancelRig()

    const cancelling = manager.cancelTask(task.id)
    await poll(1)
    abort.resolve({ data: true })

    expect(await cancelling).toBe(true)
    expect(task.status).toBe("cancelled")
    expect(notices).toEqual(["cancelled"])
  })

  test("#given a cancel whose abort is not answered yet #when the child goes idle #then the task ends as cancelled, with one notice", async () => {
    const { manager, task, notices, abort } = cancelRig()
    const asked = Promise.withResolvers<void>()
    const tryCompleteTask = manager["tryCompleteTask"].bind(manager)
    manager["tryCompleteTask"] = (...args) => {
      const completing = tryCompleteTask(...args)
      asked.resolve()
      return completing
    }

    const cancelling = manager.cancelTask(task.id)
    manager.handleEvent({ type: "session.idle", properties: { sessionID: task.sessionId } })
    await asked.promise
    abort.resolve({ data: true })

    expect(await cancelling).toBe(true)
    expect(task.status).toBe("cancelled")
    expect(notices).toEqual(["cancelled"])
  })

  test("#given a cancel whose abort is not answered yet #when the child ends on an error #then the task ends as cancelled, with one notice", async () => {
    const { manager, task, notices, abort } = cancelRig()

    const cancelling = manager.cancelTask(task.id)
    const handling = handleTerminalError(manager, task)
    await settlePrompts()
    abort.resolve({ data: true })

    expect(await cancelling).toBe(true)
    await handling
    expect(task.status).toBe("cancelled")
    expect(notices).toEqual(["cancelled"])
  })

  test("#given a cancel whose abort is not answered yet #when the task is cancelled again #then both report the one cancel", async () => {
    const { manager, task, notices, abort } = cancelRig()
    const reported: string[] = []

    const cancelling = [1, 2].map((name) => manager.cancelTask(task.id, { onCancelled: () => reported.push(`${name}: ${task.status}`) }))
    abort.resolve({ data: true })

    expect(await Promise.all(cancelling)).toEqual([true, true])
    expect(reported).toEqual(["1: cancelled", "2: cancelled"])
    expect(notices).toEqual(["cancelled"])
  })

  test("#given an abort that fails #when the poll comes by again #then the finished child completes with its result", async () => {
    const { manager, task, notices, abort, poll, parentPrompts, parentPrompted } = cancelRig()

    const cancelling = manager.cancelTask(task.id)
    await poll(1)
    expect(task.status).toBe("running")
    abort.resolve({ error: { message: "session still active" } })

    expect(await cancelling).toBe(false)
    expect(notices).toEqual([])
    await poll(1)
    expect(task.status).toBe("completed")
    await parentPrompted
    await settlePrompts()
    expect(parentPrompts).toHaveLength(1)
    expect(parentPrompts[0]).toContain("BACKGROUND TASK COMPLETED")
    expect(parentPrompts[0]).toContain("half an answer")
  })

  test("#given a terminal error during a cancel whose abort then fails #when the child's history shows only an older answer #then the parent is told about the error", async () => {
    const { manager, task, abort, poll, parentPrompts, parentPrompted } = cancelRig()

    const cancelling = manager.cancelTask(task.id)
    const handling = handleTerminalError(manager, task)
    await settlePrompts()
    expect(task.status).toBe("running")
    abort.resolve({ error: { message: "session still active" } })

    expect(await cancelling).toBe(false)
    await handling
    await poll(1)
    expect(task.status).toBe("error")
    await parentPrompted
    await settlePrompts()
    expect(parentPrompts).toHaveLength(1)
    expect(parentPrompts[0]).toContain("BACKGROUND TASK ERROR")
    expect(parentPrompts[0]).toContain(TERMINAL_ERROR)
  })

  test("#given a prompt about to be sent to the child #when a cancel begins first #then it is never sent", async () => {
    const { manager, task, abort, child, childPrompts } = cancelRig()
    task.status = "completed"
    task.completedAt = new Date()
    child.busy = false
    const status = Promise.withResolvers<void>()
    child.statusGate = status.promise
    await manager.resume({ sessionId: "ses-child", prompt: "go on", parentSessionId: "ses-parent", parentMessageId: "msg-2" })
    expect(task.status).toBe("running")

    const cancelling = manager.cancelTask(task.id, { skipNotification: true })
    status.resolve()
    await settlePrompts()
    expect(childPrompts).toEqual([])
    abort.resolve({ data: true })

    expect(await cancelling).toBe(true)
    await settlePrompts()
    expect(childPrompts).toEqual([])
    expect(task.status).toBe("cancelled")
  })

  test("#given a prompt held back by a cancel #when its abort fails #then the prompt is sent", async () => {
    const { manager, task, abort, child, childPrompts } = cancelRig()
    task.status = "completed"
    task.completedAt = new Date()
    child.busy = false
    const status = Promise.withResolvers<void>()
    child.statusGate = status.promise
    await manager.resume({ sessionId: "ses-child", prompt: "go on", parentSessionId: "ses-parent", parentMessageId: "msg-2" })

    const cancelling = manager.cancelTask(task.id)
    status.resolve()
    await settlePrompts()
    abort.resolve({ error: { message: "session still active" } })

    expect(await cancelling).toBe(false)
    await settlePrompts()
    expect(childPrompts).toHaveLength(1)
    expect(childPrompts[0]).toContain("go on")
    expect(task.status).toBe("running")
  })

  test("#given a cancel whose abort is not answered yet #when the manager shuts down #then no cancel is reported", async () => {
    const { manager, task, notices, abort } = cancelRig()
    const reported: string[] = []

    const cancelling = manager.cancelTask(task.id, { onCancelled: () => reported.push(task.status) })
    const closing = manager.shutdown()
    abort.resolve({ data: true })

    expect(await cancelling).toBe(false)
    await closing
    expect(reported).toEqual([])
    expect(notices).toEqual([])
  })

  test("#given an abort that hangs until its limit #when the poll comes by several times #then the task stays running until the limit and completes after it", async () => {
    const { manager, task, notices, poll, parentPrompts, parentPrompted } = cancelRig()
    const limits: Array<() => void> = []
    const realSetTimeout = globalThis.setTimeout
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) => {
      if (ms !== ABORT_LIMIT_MS) return realSetTimeout(run, ms)
      limits.push(run)
      return realSetTimeout(() => {}, 0)
    }) as typeof setTimeout)
    try {
      const cancelling = manager.cancelTask(task.id)
      await poll(4)
      expect(task.status).toBe("running")
      expect(notices).toEqual([])
      expect(limits).toHaveLength(1)
      limits[0]?.()

      expect(await cancelling).toBe(false)
      await poll(1)
      expect(task.status).toBe("completed")
      await parentPrompted
      expect(parentPrompts).toHaveLength(1)
      expect(parentPrompts[0]).toContain("BACKGROUND TASK COMPLETED")
    } finally {
      timers.mockRestore()
    }
  })
})
