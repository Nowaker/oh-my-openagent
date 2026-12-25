import { describe, expect, test } from "bun:test"
import { tmpdir } from "node:os"
import type { PluginInput } from "@opencode-ai/plugin"
import { BackgroundManager } from "./manager"
import type { BackgroundTask } from "./types"

function createManager(config?: { modelConcurrency: Record<string, number> }): BackgroundManager {
  const directory = tmpdir()
  const client = {
    session: {
      status: async () => ({ data: {} }),
      get: async () => ({ data: { id: "ses" } }),
      prompt: async () => ({}),
      promptAsync: async () => ({}),
      abort: async () => ({}),
      todo: async () => ({ data: [] }),
      messages: async () => ({ data: [] }),
    },
  }
  const ctx: PluginInput = {
    project: { id: "test-project", worktree: directory, time: { created: Date.now() } },
    directory,
    worktree: directory,
    serverUrl: new URL("http://localhost:4096"),
    $: {} as PluginInput["$"],
    client: client as unknown as PluginInput["client"],
  } as PluginInput
  return new BackgroundManager({ pluginContext: ctx, config, enableParentSessionNotifications: false })
}

const ORIGINAL_START = new Date(Date.now() - 10 * 60_000)

describe("BackgroundManager.adoptForegroundSession", () => {
  test("#given a session the manager does not know #when it is adopted #then it runs as a background task under an id of its own", async () => {
    // given
    const manager = createManager()

    try {
      // when
      const task = await manager.adoptForegroundSession({
        sessionId: "ses_abcd1234",
        parentSessionId: "ses_parent",
        description: "long task",
        agent: "explore",
        wake: "none",
        startedAt: ORIGINAL_START,
      })

      // then
      expect(task.id).toMatch(/^bg_/)
      expect(task.status).toBe("running")
      expect(task.wake).toBe("none")
      expect(manager.getTask(task.id)?.sessionId).toBe("ses_abcd1234")
      expect(task.startedAt).toEqual(ORIGINAL_START)
    } finally {
      manager.shutdown()
    }
  })

  test("#given the session already has a finished task record #when it is adopted #then that record runs again rather than a second one", async () => {
    // given
    const manager = createManager()
    const finished: BackgroundTask = {
      id: "bg_old",
      sessionId: "ses_cont1234",
      parentSessionId: "ses_old_parent",
      parentMessageId: "msg",
      description: "earlier",
      prompt: "p",
      agent: "explore",
      status: "completed",
      startedAt: new Date(Date.now() - 60_000),
      completedAt: new Date(Date.now() - 30_000),
    }
    manager["tasks"].set(finished.id, finished)

    try {
      // when
      const task = await manager.adoptForegroundSession({
        sessionId: "ses_cont1234",
        parentSessionId: "ses_parent",
        description: "continued",
        agent: "explore",
        wake: "each",
        startedAt: ORIGINAL_START,
      })

      // then
      expect(task.id).toBe("bg_old")
      expect(task.status).toBe("running")
      expect(task.completedAt).toBeUndefined()
      expect(task.startedAt).toEqual(ORIGINAL_START)
      expect(task.parentSessionId).toBe("ses_parent")
      expect([...manager["tasks"].keys()]).toEqual(["bg_old"])
    } finally {
      manager.shutdown()
    }
  })

  describe("#given a foreground call that holds the only slot of its model", () => {
    const MODEL = "anthropic/claude-opus-5-5"
    const adopt = (manager: BackgroundManager, sessionId = "ses_abcd1234") =>
      manager.adoptForegroundSession({
        sessionId,
        parentSessionId: "ses_parent",
        description: "long task",
        agent: "explore",
        wake: "none",
        startedAt: ORIGINAL_START,
        heldSlot: MODEL,
      })
    const createHolder = async () => {
      const manager = createManager({ modelConcurrency: { [MODEL]: 1 } })
      await manager.acquireSyncSubagentConcurrency(MODEL)
      return { manager, count: () => manager["concurrencyManager"].getCount(MODEL) }
    }

    test("#when its child is adopted #then the slot stays taken once, and is free when the task ends", async () => {
      const { manager, count } = await createHolder()
      try {
        const task = await adopt(manager)
        expect(count()).toBe(1)
        await manager.cancelTask(task.id, { source: "test", skipNotification: true })
        expect(count()).toBe(0)
      } finally {
        await manager.shutdown()
      }
    })

    test("#when a task that already has a slot tracks the child #then the call's slot is freed", async () => {
      const { manager, count } = await createHolder()
      try {
        const first = await adopt(manager)
        manager["concurrencyManager"]["counts"].set(MODEL, 2)
        expect(await adopt(manager)).toBe(first)
        expect(count()).toBe(1)
      } finally {
        await manager.shutdown()
      }
    })

    test("#when the adoption fails #then the slot is still the call's to free", async () => {
      const { manager, count } = await createHolder()
      try {
        manager["taskRecovery"].owns = () => false
        await expect(adopt(manager)).rejects.toThrow()
        expect(count()).toBe(1)
      } finally {
        await manager.shutdown()
      }
    })
  })

  test("#given two children created in the same minutes, with ids that begin alike #when both are adopted #then each has a task", async () => {
    const manager = createManager()
    const adopt = (sessionId: string) =>
      manager.adoptForegroundSession({
        sessionId,
        parentSessionId: "ses_parent",
        description: "long task",
        agent: "explore",
        wake: "none",
        startedAt: ORIGINAL_START,
      })
    try {
      const tasks = [await adopt("ses_d66e99fd0ffe1"), await adopt("ses_d66e88fd0ffe2")]
      expect(tasks.map((task) => task.sessionId)).toEqual(["ses_d66e99fd0ffe1", "ses_d66e88fd0ffe2"])
    } finally {
      await manager.shutdown()
    }
  })
})
