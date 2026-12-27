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

/** A child with a finished answer, gone from the status list as soon as its first abort has begun, which `abort` answers. */
function cancelRig() {
  const abort = Promise.withResolvers<unknown>()
  const child = { running: true }
  const client = {
    session: {
      status: async () => ({ data: child.running ? { "ses-child": { type: "busy" } } : {} }),
      get: async () => ({ data: { id: "ses-child", directory: tmpdir() } }),
      prompt: async () => ({}),
      promptAsync: async () => ({}),
      abort: () => {
        const first = child.running
        child.running = false
        return first ? abort.promise : Promise.resolve({ data: true })
      },
      todo: async () => ({ data: [] }),
      messages: async () => ({
        data: [
          { info: { id: "msg_1", role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "look" }] },
          {
            info: { id: "msg_2", role: "assistant", parentID: "msg_1", finish: "stop", time: { created: 2, completed: 3 } },
            parts: [{ type: "text", text: "half an answer" }],
          },
        ],
      }),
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
  return { manager, task, notices, abort, poll }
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
    await manager["handleSessionErrorEvent"]({
      event: { type: "session.error", properties: { sessionID: task.sessionId } },
      task,
      errorInfo: { name: "ProviderAuthError", message: TERMINAL_ERROR },
      errorName: "ProviderAuthError",
      errorMessage: TERMINAL_ERROR,
    })
    abort.resolve({ data: true })

    expect(await cancelling).toBe(true)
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
    const { manager, task, notices, abort, poll } = cancelRig()

    const cancelling = manager.cancelTask(task.id)
    await poll(1)
    expect(task.status).toBe("running")
    abort.resolve({ error: { message: "session still active" } })

    expect(await cancelling).toBe(false)
    expect(notices).toEqual([])
    await poll(1)
    expect(task.status).toBe("completed")
    expect(notices).toEqual(["completed"])
  })

  test("#given an abort that hangs until its limit #when the poll comes by several times #then the task stays running until the limit and completes after it", async () => {
    const { manager, task, notices, poll } = cancelRig()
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
      expect(notices).toEqual(["completed"])
    } finally {
      timers.mockRestore()
    }
  })
})
