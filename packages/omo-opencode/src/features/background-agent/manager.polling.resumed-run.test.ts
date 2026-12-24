/// <reference types="bun-types" />

import { describe, test, expect } from "bun:test"
import { tmpdir } from "node:os"
import type { PluginInput } from "@opencode-ai/plugin"
import { BackgroundManager } from "./manager"
import type { BackgroundTask } from "./types"

type StoredMessage = {
  info: { role: string; id: string; parentID?: string; finish?: string; time: { created: number; completed?: number } }
  parts: Array<{ type: string; text?: string }>
}

function createPluginContext(client: object): PluginInput {
  const directory = tmpdir()
  return {
    project: { id: "test-project", worktree: directory, time: { created: Date.now() } },
    directory,
    worktree: directory,
    serverUrl: new URL("http://localhost:4096"),
    $: {} as PluginInput["$"],
    client: client as PluginInput["client"],
  }
}

/*
 * A resumed child keeps its earlier run's answer in its history. Between the continuation being admitted and the
 * child's loop starting, opencode reports the session idle (absent from session.status), so a poll in that window
 * once read the old answer as the new run's output, completed the task and aborted the child, cancelling the
 * continuation before it ran (2026-11-18, ses_e141de0d1ffeKiqOglmynGpUao).
 */
describe("BackgroundManager polling a resumed run", () => {
  const sessionId = "ses_resumed_child"
  const earlier = Date.now() - 60_000

  function rig(aheadMs = 0) {
    const messages: StoredMessage[] = [
      { info: { role: "user", id: "msg_1", time: { created: earlier + aheadMs } }, parts: [{ type: "text", text: "go" }] },
      {
        info: { role: "assistant", id: "msg_2", parentID: "msg_1", finish: "stop", time: { created: earlier + aheadMs + 1, completed: earlier + aheadMs + 2 } },
        parts: [{ type: "text", text: "earlier answer" }],
      },
    ]
    const aborted: string[] = []
    let prompted = 0
    const client = {
      session: {
        status: async () => ({ data: {} }),
        get: async () => ({ data: { id: sessionId } }),
        prompt: async () => ({}),
        promptAsync: async () => {
          prompted += 1
          return {}
        },
        abort: async (input: { path: { id: string } }) => {
          aborted.push(input.path.id)
          return {}
        },
        todo: async () => ({ data: [] }),
        messages: async () => ({ data: messages.toSorted((a, b) => a.info.time.created - b.info.time.created) }),
      },
    }
    const manager = new BackgroundManager({
      pluginContext: createPluginContext(client),
      config: undefined,
      enableParentSessionNotifications: false,
    })
    const task: BackgroundTask = {
      id: "bg_resumed",
      sessionId,
      parentSessionId: "parent-session",
      parentMessageId: "parent-msg",
      description: "resumed task",
      prompt: "go",
      agent: "explore",
      status: "completed",
      startedAt: new Date(earlier),
      completedAt: new Date(earlier + 2),
      concurrencyGroup: "explore",
    }
    manager["tasks"].set(task.id, task)
    // The earlier run's output was seen as it streamed.
    manager["markSessionOutputObserved"](sessionId)
    return { manager, task, messages, aborted, promptCount: () => prompted }
  }

  async function resume(manager: BackgroundManager): Promise<void> {
    await manager.resume({
      sessionId,
      prompt: "continue with the next step",
      parentSessionId: "parent-session",
      parentMessageId: "parent-msg-2",
    })
  }

  test("#given only the earlier run's answer #when polled before the continuation starts #then the task keeps running and the child is not aborted", async () => {
    const { manager, task, aborted, promptCount } = rig()

    await resume(manager)
    for (let attempt = 0; attempt < 50 && promptCount() === 0; attempt += 1) await Promise.resolve()
    await manager["pollRunningTasks"]()

    expect(promptCount()).toBe(1)
    expect(task.status).toBe("running")
    expect(aborted).toEqual([])
    await manager.shutdown()
  })

  test("#given an answer written after the resume #when polled #then the resumed run completes", async () => {
    const { manager, task, messages } = rig()

    await resume(manager)
    const now = Date.now()
    messages.push(
      { info: { role: "user", id: "msg_3", time: { created: now } }, parts: [{ type: "text", text: "continue" }] },
      {
        info: { role: "assistant", id: "msg_4", finish: "stop", time: { created: now + 1, completed: now + 2 } },
        parts: [{ type: "text", text: "next answer" }],
      },
    )
    await manager["pollRunningTasks"]()

    expect(task.status).toBe("completed")
    await manager.shutdown()
  })

  test("#given an earlier run dated an hour ahead #when polled before and after the new prompt is answered #then only the new answer completes the run", async () => {
    // given
    const { manager, task, messages, aborted } = rig(3_600_000)

    // when
    await resume(manager)
    await manager["pollRunningTasks"]()
    const beforePrompt = task.status
    const now = Date.now()
    messages.push({ info: { role: "user", id: "msg_3", time: { created: now } }, parts: [{ type: "text", text: "continue" }] })
    await manager["pollRunningTasks"]()
    const beforeAnswer = task.status
    const abortedEarly = [...aborted]
    messages.push({
      info: { role: "assistant", id: "msg_4", parentID: "msg_3", finish: "stop", time: { created: now + 1, completed: now + 2 } },
      parts: [{ type: "text", text: "next answer" }],
    })
    await manager["pollRunningTasks"]()
    const afterAnswer = task.status
    await manager.shutdown()

    // then
    expect([beforePrompt, beforeAnswer, afterAnswer]).toEqual(["running", "running", "completed"])
    expect(abortedEarly).toEqual([])
  })
})
