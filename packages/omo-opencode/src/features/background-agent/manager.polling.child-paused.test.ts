/// <reference types="bun-types" />

import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test"
import { tmpdir } from "node:os"
import type { PluginInput } from "@opencode-ai/plugin"
import { MODEL_PROVIDERS } from "../../config/schema/provider-models"
import { BackgroundManager } from "./manager"
import { mergeParentWakeNotifications } from "./parent-wake-dedupe"
import { UNANSWERED_PROMPT_IDLE_POLLS } from "./session-stopped-on-error"
import type { BackgroundTask } from "./types"

const PARK = {
  at: 1_800_000_000_000,
  state: "paused",
  mode: "soft",
  source: { kind: "api", client: "no_routable_account" },
  reason: "No routable ChatGPT account: every seat is spent",
  error: { model: { providerID: "openai", modelID: "gpt-6.2-sol" } },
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

type Wake = { readonly notification: string; readonly shouldReply: boolean }

function createManager(
  state: { status: Record<string, unknown>; statuses?: () => unknown; storedPause?: () => unknown; session?: () => unknown; messages?: unknown[] | (() => unknown[]); todos?: () => unknown[]; goal?: boolean },
  sessionID: string,
  config?: object,
) {
  const aborted: string[] = []
  const client = {
    session: {
      status: async () => state.statuses?.() ?? ({ data: { [sessionID]: state.status } }),
      get: async () => state.session?.() ?? ({ data: { id: sessionID, metadata: { pause: state.storedPause ? state.storedPause() : state.status.paused } } }),
      prompt: async () => ({}),
      promptAsync: async () => ({}),
      abort: async () => {
        aborted.push(sessionID)
        return {}
      },
      todo: async () => ({ data: state.todos?.() ?? [] }),
      messages: async (input?: { query?: { limit?: number } }) => {
        const messages = typeof state.messages === "function" ? state.messages() : (state.messages ?? [])
        return { data: messages.slice(-(input?.query?.limit ?? messages.length)) }
      },
    },
  }
  const manager = new BackgroundManager({
    pluginContext: createPluginContext(client),
    config: config as never,
    enableParentSessionNotifications: true,
    hasActiveGoal: () => state.goal === true,
  })
  const wakes: Wake[] = []
  const waiting: Array<{ readonly count: number; readonly resolve: () => void }> = []
  manager["queuePendingParentWake"] = (_parent: string, notification: string, _context: unknown, shouldReply: boolean) => {
    wakes.push({ notification, shouldReply })
    for (const { count, resolve } of waiting) if (wakes.length >= count) resolve()
  }
  /** Resolves once the parent was sent that many notices; the last one of a run is queued after its poll. */
  const told = async (count: number): Promise<void> => {
    if (wakes.length >= count) return
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    waiting.push({ count, resolve })
    const timeout = setTimeout(() => reject(new Error(`the parent was told ${wakes.length} of ${count} notices`)), 5_000)
    try {
      await promise
    } finally {
      clearTimeout(timeout)
    }
  }
  return { manager, wakes, aborted, told }
}

function createRunningTask(sessionId: string, over: Partial<BackgroundTask> = {}): BackgroundTask {
  return {
    id: `bg_test_${sessionId}`,
    sessionId,
    parentSessionId: "parent-session",
    parentMessageId: "parent-msg",
    description: "test task",
    prompt: "test",
    agent: "explore",
    status: "running",
    startedAt: new Date(),
    progress: { toolCalls: 0, lastUpdate: new Date() },
    ...over,
  }
}

async function poll(manager: BackgroundManager, times = 1): Promise<void> {
  for (let index = 0; index < times; index++) {
    await manager["pollRunningTasks"].call(manager)
    await Promise.all(manager["silentChildren"].checks.values())
  }
}

afterEach(() => { setSystemTime() })

describe("BackgroundManager polling a child session that is paused", () => {
  test("#given a child parked on a spent pool #when polled #then the parent is woken once with why, and told once when it runs again", async () => {
    // given
    const state = { status: { type: "idle", paused: PARK } as Record<string, unknown> }
    const { manager, wakes } = createManager(state, "ses-parked")
    const task = createRunningTask("ses-parked")
    manager["tasks"].set(task.id, task)

    // when
    await poll(manager, 3)

    // then
    expect(wakes).toHaveLength(1)
    expect(wakes[0]?.shouldReply).toBe(true)
    expect(wakes[0]?.notification).toContain("[BACKGROUND TASK PAUSED]")
    expect(wakes[0]?.notification).toContain("Meridian, which has no account that can serve openai/gpt-6.2-sol")
    expect(wakes[0]?.notification).toContain("No routable ChatGPT account: every seat is spent")
    expect(task.status).toBe("running")

    // when it is unpaused and works again
    const before = task.progress?.lastUpdate.getTime() ?? 0
    state.status = { type: "busy" }
    await poll(manager, 2)
    await manager.shutdown()

    // then
    expect(wakes.map((wake) => [wake.notification.split("\n")[1], wake.shouldReply])).toEqual([
      ["[BACKGROUND TASK PAUSED]", true],
      ["[BACKGROUND TASK RESUMED]", false],
    ])
    expect(task.status).toBe("running")
    expect(task.progress?.lastUpdate.getTime() ?? 0).toBeGreaterThanOrEqual(before)
  })

  test("#given a child paused, resumed, paused and resumed again while its parent is busy #when the notices are merged into one wake #then none is dropped as a repeat, and each names its pause's time", async () => {
    // given
    const state = { status: {} as Record<string, unknown> }
    const { manager, wakes } = createManager(state, "ses-paused-twice")
    const task = createRunningTask("ses-paused-twice")
    manager["tasks"].set(task.id, task)
    const now = Date.now()
    const pausedAt = [now - 2_000, now - 1_000]

    // when
    for (const at of pausedAt) {
      state.status = { type: "idle", paused: { at, state: "paused", mode: "soft", source: { kind: "tui" } } }
      await poll(manager)
      state.status = { type: "busy" }
      await poll(manager)
    }
    await manager.shutdown()

    // then
    const merged = wakes.reduce<string[]>((held, wake) => mergeParentWakeNotifications(held, wake.notification), [])
    expect(merged.map((notification) => notification.split("\n")[1])).toEqual([
      "[BACKGROUND TASK PAUSED]",
      "[BACKGROUND TASK RESUMED]",
      "[BACKGROUND TASK PAUSED]",
      "[BACKGROUND TASK RESUMED]",
    ])
    for (const [index, notification] of merged.entries()) {
      expect(notification).toContain(new Date(pausedAt[Math.floor(index / 2)]!).toISOString())
    }
  })

  test.each([
    ["its answer was finished", { finish: "stop" }, 0, true],
    ["a tool step was finished", { finish: "tool-calls" }, 0, false],
    ["its answer was finished, but only that of an earlier run", { finish: "stop" }, 60_000, false],
  ])("#given a child paused just as %s #when polled #then only its own finished answer is offered in the PAUSED notice, and the task keeps running", async (_name, end, earlierBy, ready) => {
    // given
    const started = Date.now() - 60_000
    const paused = { at: started + 50, state: "paused", mode: "soft", source: { kind: "tui" } }
    let reads = 0
    const messages = () => {
      reads++
      return [
        { info: { id: "msg_1", role: "user", time: { created: started - earlierBy + 10 } }, parts: [{ type: "text", text: "Review the diff" }] },
        {
          info: { id: "msg_2", role: "assistant", parentID: "msg_1", ...end, time: { created: started - earlierBy + 20, completed: started - earlierBy + 30 } },
          parts: [{ type: "text", text: "The diff looks right" }],
        },
      ]
    }
    const { manager, wakes, aborted } = createManager({ status: { type: "idle", paused }, messages }, "ses-answer-then-pause")
    const task = createRunningTask("ses-answer-then-pause", { startedAt: new Date(started), runOutputSince: started })
    manager["tasks"].set(task.id, task)

    // when
    await poll(manager)
    const readsForNotice = reads
    await poll(manager, 2)
    const state = { status: task.status, aborted: [...aborted], reads }
    await manager.shutdown()

    // then
    expect(state).toEqual({ status: "running", aborted: [], reads: readsForNotice })
    expect(wakes).toHaveLength(1)
    expect(wakes[0]?.notification).toContain("[BACKGROUND TASK PAUSED]")
    expect(wakes[0]?.notification.includes(`background_output(task_id="${task.id}"`)).toBe(ready)
  })

  const endedStep = (started: number) => [
    { info: { id: "msg_1", role: "user", time: { created: started + 10 } }, parts: [{ type: "text", text: "Review the diff" }] },
    {
      info: { id: "msg_2", role: "assistant", parentID: "msg_1", finish: "tool-calls", ended: "cancel", time: { created: started + 20, completed: started + 30 } },
      parts: [{ type: "text", text: "Reading the first file" }, { type: "tool", tool: "read", state: { status: "completed", input: {}, output: "ok" } }],
    },
  ]

  test.each([
    ["before its pause was announced", false],
    ["after its pause was announced", true],
  ])("#given a person cancels a paused child %s #when polled #then the task ends although the pause is still there, with a note", async (_name, announcedFirst) => {
    // given
    const started = Date.now() - 60_000
    const paused = { at: started + 25, state: "paused", mode: "soft", source: { kind: "tui" } }
    const ended = endedStep(started)
    const running = [ended[0]!, { ...ended[1]!, info: { ...ended[1]!.info, ended: undefined } }]
    const state = { status: { type: "idle", paused } as Record<string, unknown>, messages: announcedFirst ? running : ended }
    const sessionID = `ses-cancelled-paused-${announcedFirst}`
    const { manager, wakes } = createManager({ status: state.status, messages: () => state.messages }, sessionID)
    const task = createRunningTask(sessionID, { startedAt: new Date(started) })
    manager["tasks"].set(task.id, task)
    if (announcedFirst) {
      await poll(manager, 2)
      expect(task.status).toBe("running")
      state.messages = ended
      manager.handleEvent({ type: "message.updated", properties: { sessionID, info: { ...ended[1]!.info, sessionID } } })
    }

    // when
    await poll(manager)
    const status = task.status
    await manager.shutdown()

    // then
    expect(status).toBe("completed")
    expect(wakes.map((wake) => wake.notification.split("\n")[1])).toEqual([
      ...(announcedFirst ? ["[BACKGROUND TASK PAUSED]"] : []),
      "[BACKGROUND TASK COMPLETED]",
    ])
    expect(wakes.at(-1)?.notification).toMatch(/<note>.+<\/note>/)
  })

  test("#given a prompt or a resubmission stored after the turn a person ended #when the paused child is polled #then the task goes on", async () => {
    // given
    const started = Date.now() - 60_000
    const paused = { at: started + 25, state: "paused", mode: "soft", source: { kind: "tui" } }
    const waiting = [
      ["prompt", {}],
      ["resubmission", { resubmittedFrom: "msg_1" }],
    ] as const
    for (const [name, mark] of waiting) {
      const sessionID = `ses-ended-then-${name}`
      const messages = [
        ...endedStep(started),
        { info: { id: "msg_3", role: "user", ...mark, time: { created: started + 40 } }, parts: [{ type: "text", text: "Go on with the second file" }] },
      ]
      const { manager, wakes } = createManager({ status: { type: "idle", paused }, messages }, sessionID)
      const task = createRunningTask(sessionID, { startedAt: new Date(started) })
      manager["tasks"].set(task.id, task)

      // when
      await poll(manager)
      manager.handleEvent({ type: "message.updated", properties: { sessionID, info: { ...messages[1]!.info, sessionID } } })
      await poll(manager, 2)
      const status = task.status
      await manager.shutdown()

      // then
      expect([name, status]).toEqual([name, "running"])
      expect(wakes.map((wake) => wake.notification.split("\n")[1])).toEqual(["[BACKGROUND TASK PAUSED]"])
    }
  })

  const FAILED = { ...PARK, source: { kind: "api", client: "step_failed" }, reason: "The connection to ChatGPT failed. Next try at 05:40.", error: undefined }
  const MINUTE = 60_000
  const titles = (wakes: readonly Wake[]) => wakes.map((wake) => wake.notification.split("\n")[1])

  test("#given a child whose step fails and is tried again #when it goes on within a quarter of an hour #then its parent hears nothing", async () => {
    // given
    const since = Date.now() - 14 * MINUTE
    const state = { status: { type: "idle", paused: { ...FAILED, at: since, resumeAt: since + MINUTE } } as Record<string, unknown>, messages: [] as unknown[] }
    const { manager, wakes } = createManager(state, "ses-failing")
    const task = createRunningTask("ses-failing")
    manager["tasks"].set(task.id, task)

    // when it fails twice in a row, and then a step ends whole
    await poll(manager)
    state.status = { type: "busy" }
    await poll(manager)
    state.status = { type: "idle", paused: { ...FAILED, at: since + 13 * MINUTE } }
    await poll(manager)
    expect(task.failedStepWait?.since).toBe(since)
    state.status = { type: "busy" }
    state.messages = [{ info: { id: "msg_1", role: "assistant", finish: "tool-calls", time: { created: Date.now(), completed: Date.now() } }, parts: [] }]
    await poll(manager)
    await manager.shutdown()

    // then
    expect(wakes).toEqual([])
    expect(task.failedStepWait).toBeUndefined()
    expect(task.status).toBe("running")
  })

  const step = (id: string, completed: number, parts: unknown[] = []) =>
    ({ info: { id, role: "assistant", finish: "tool-calls", time: { created: completed, completed } }, parts })

  test("#given a child whose step keeps failing #when a quarter of an hour is over #then its parent is told once with the next try, and that it runs again only after a finished step", async () => {
    // given
    const since = Date.now()
    const failing = (minute: number, next: number) => ({ type: "idle", paused: { ...FAILED, at: since + minute * MINUTE, resumeAt: since + next * MINUTE } })
    const state = { status: failing(0, 1) as Record<string, unknown>, messages: [] as unknown[] }
    const { manager, wakes } = createManager(state, "ses-stuck")
    const task = createRunningTask("ses-stuck")
    manager["tasks"].set(task.id, task)

    // when it fails again and again, the last time with a step that had called a tool
    await poll(manager)
    setSystemTime(since + 14 * MINUTE)
    state.status = failing(8, 18)
    await poll(manager)
    expect(wakes).toEqual([])
    setSystemTime(since + 18 * MINUTE)
    state.status = { type: "busy" }
    state.messages = [step("msg_1", since + 18 * MINUTE, [{ type: "retry" }])]
    await poll(manager)
    state.status = failing(18, 33)
    await poll(manager, 2)
    expect(titles(wakes)).toEqual(["[BACKGROUND TASK PAUSED]"])
    expect(wakes[0]?.notification).toContain(`next at ${new Date(since + 33 * MINUTE).toISOString()}`)
    expect(wakes[0]?.notification).toContain(`Paused at: ${new Date(since).toISOString()}`)
    setSystemTime(since + 34 * MINUTE)
    state.status = { type: "busy" }
    await poll(manager)
    expect(wakes).toHaveLength(1)
    state.messages = [...state.messages, step("msg_2", since + 34 * MINUTE)]
    await poll(manager, 2)
    await manager.shutdown()

    // then
    expect(titles(wakes)).toEqual(["[BACKGROUND TASK PAUSED]", "[BACKGROUND TASK RESUMED]"])
  })

  test("#given a step that ended whole between two polls #when the next one fails #then that is a failure of its own", async () => {
    // given
    const since = Date.now()
    const state = { status: { type: "idle", paused: { ...FAILED, at: since } } as Record<string, unknown>, messages: [] as unknown[] }
    const { manager, wakes } = createManager(state, "ses-again")
    const task = createRunningTask("ses-again")
    manager["tasks"].set(task.id, task)

    // when
    await poll(manager)
    setSystemTime(since + 60 * MINUTE)
    state.messages = [step("msg_1", since + 59 * MINUTE)]
    state.status = { type: "idle", paused: { ...FAILED, at: since + 60 * MINUTE } }
    await poll(manager)
    await manager.shutdown()

    // then
    expect(wakes).toEqual([])
    expect(task.failedStepWait?.since).toBe(since + 60 * MINUTE)
  })

  test("#given a history that cannot be read as another step fails #when the next poll can read it #then the old failure's time does not count for the new one", async () => {
    // given
    const since = Date.now()
    let readable = false
    const state = {
      status: { type: "idle", paused: { ...FAILED, at: since } } as Record<string, unknown>,
      messages: () => {
        if (!readable) throw new Error("the server is busy")
        return [step("msg_1", since + 14 * MINUTE)]
      },
    }
    const { manager, wakes } = createManager(state, "ses-unread")
    const task = createRunningTask("ses-unread")
    manager["tasks"].set(task.id, task)
    await poll(manager)

    // when
    setSystemTime(since + 15 * MINUTE)
    state.status = { type: "idle", paused: { ...FAILED, at: since + 15 * MINUTE } }
    await poll(manager)
    expect(wakes).toEqual([])
    readable = true
    await poll(manager)
    await manager.shutdown()

    // then
    expect(wakes).toEqual([])
    expect(task.failedStepWait?.since).toBe(since + 15 * MINUTE)
  })

  test("#given a child that waits to try a failed step again #when a park takes its place and is gone before it is read #then its parent hears nothing", async () => {
    // given
    const state = {
      status: { type: "idle", paused: { ...FAILED, at: Date.now() } } as Record<string, unknown>,
      storedPause: () => undefined,
    }
    const { manager, wakes } = createManager(state, "ses-parked")
    const task = createRunningTask("ses-parked")
    manager["tasks"].set(task.id, task)
    await poll(manager)

    // when
    state.status = { type: "idle", paused: { ...PARK, at: Date.now() + 1 } }
    await poll(manager)
    state.status = { type: "busy" }
    await poll(manager)
    await manager.shutdown()

    // then
    expect(wakes).toEqual([])
  })

  test("#given a child cancelled while its step kept failing #when its task goes on in a new run #then its parent hears nothing of the old wait", async () => {
    // given
    const state = { status: { type: "idle", paused: { ...FAILED, at: Date.now() } } as Record<string, unknown> }
    const { manager, wakes } = createManager(state, "ses-new-run")
    const task = createRunningTask("ses-new-run")
    manager["tasks"].set(task.id, task)
    await poll(manager)
    expect(task.failedStepWait).toBeDefined()

    // when
    manager["beginTaskRun"](task, { runId: "run_2", status: "running", startedAt: new Date() })
    state.status = { type: "busy" }
    await poll(manager)
    await manager.shutdown()

    // then
    expect(wakes).toEqual([])
    expect(task.pausedAt).toBeUndefined()
  })

  test("#given a child that waits to try a failed step again #when a person pauses it #then the parent is told of that pause at once", async () => {
    // given
    const state = { status: { type: "idle", paused: { ...FAILED, at: Date.now() } } as Record<string, unknown> }
    const { manager, wakes } = createManager(state, "ses-taken")
    const task = createRunningTask("ses-taken")
    manager["tasks"].set(task.id, task)

    // when
    await poll(manager)
    state.status = { type: "idle", paused: { ...FAILED, at: Date.now() + 1, source: { kind: "tui" }, reason: undefined } }
    await poll(manager)
    state.status = { type: "busy" }
    await poll(manager)
    await manager.shutdown()

    // then
    expect(titles(wakes)).toEqual(["[BACKGROUND TASK PAUSED]", "[BACKGROUND TASK RESUMED]"])
    expect(wakes[0]?.notification).toContain("a person")
  })

  test("#given a parked child with no progress for hours #when polled #then its parent hears nothing of its silence, unlike that of a busy child", async () => {
    // given
    const longAgo = new Date(Date.now() - 3 * 3_600_000)
    const config = { staleTimeoutMs: 60_000, messageStalenessTimeoutMs: 60_000 }
    const parked = createManager({ status: { type: "idle", paused: PARK } }, "ses-old-park", config)
    const parkedTask = createRunningTask("ses-old-park", { startedAt: longAgo, progress: { toolCalls: 1, lastUpdate: longAgo } })
    parked.manager["tasks"].set(parkedTask.id, parkedTask)
    const busy = createManager({ status: { type: "busy" } }, "ses-old-busy", config)
    const busyTask = createRunningTask("ses-old-busy", { startedAt: longAgo, progress: { toolCalls: 1, lastUpdate: longAgo } })
    busy.manager["tasks"].set(busyTask.id, busyTask)

    // when
    await poll(parked.manager)
    await poll(busy.manager, 3)
    await parked.manager.shutdown()
    await busy.manager.shutdown()

    // then
    expect([parkedTask.status, busyTask.status]).toEqual(["running", "running"])
    expect(parked.wakes.map((wake) => wake.notification.split("\n")[1])).toEqual(["[BACKGROUND TASK PAUSED]"])
    expect(busy.wakes.map((wake) => [wake.notification.split("\n")[1], wake.shouldReply])).toEqual([["[BACKGROUND TASK SILENT]", true]])
  })

  test("#given an idle child without a result for hours #when polled #then its parent is told once, unless a child of its own still runs", async () => {
    // given
    const longAgo = new Date(Date.now() - 3 * 3_600_000)
    const over = { startedAt: longAgo, progress: { toolCalls: 1, lastUpdate: longAgo } }
    const alone = createManager({ status: { type: "idle" } }, "ses-idle")
    const aloneTask = createRunningTask("ses-idle", over)
    alone.manager["tasks"].set(aloneTask.id, aloneTask)
    const waiting = createManager({ status: { type: "idle" } }, "ses-waiting")
    const waitingTask = createRunningTask("ses-waiting", over)
    waiting.manager["tasks"].set(waitingTask.id, waitingTask)
    const ownChild = createRunningTask("ses-own-child", { parentSessionId: "ses-waiting" })
    waiting.manager["tasks"].set(ownChild.id, ownChild)
    waiting.manager["tasksByParentSession"].set("ses-waiting", new Set([ownChild.id]))

    // when
    await poll(alone.manager, 3)
    await poll(waiting.manager, 3)
    await alone.manager.shutdown()
    await waiting.manager.shutdown()

    // then
    expect(alone.wakes.map((wake) => wake.notification.split("\n")[1])).toEqual(["[BACKGROUND TASK SILENT]"])
    expect(waiting.wakes).toEqual([])
  })

  test.each([
    ["with an open todo", { todos: () => [{ id: "todo_1", content: "Finish", status: "in_progress", priority: "high" }] }],
    ["whose todos cannot be read", { todos: () => { throw new Error("database is locked") } }],
    ["with an active goal", { goal: true }],
    ["whose prompt still waits", { messages: [{ info: { id: "msg_1", role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "Review the diff" }] }] }],
  ])("#given an idle child without a result for hours %s #when polled #then its parent is not told", async (_name, over) => {
    // given
    const longAgo = new Date(Date.now() - 3 * 3_600_000)
    const { manager, wakes } = createManager({ status: { type: "idle" }, ...over }, "ses-idle-may-go-on")
    const task = createRunningTask("ses-idle-may-go-on", { startedAt: longAgo, progress: { toolCalls: 1, lastUpdate: longAgo } })
    manager["tasks"].set(task.id, task)

    // when
    await poll(manager, 3)
    const status = task.status
    await manager.shutdown()

    // then
    expect(status).toBe("running")
    expect(wakes).toEqual([])
  })

  test("#given an idle child without a result for hours #when its history cannot be read #then its parent is told only after it could be", async () => {
    // given
    const longAgo = new Date(Date.now() - 3 * 3_600_000)
    let readable = false
    const messages = () => {
      if (!readable) throw new Error("database is locked")
      return []
    }
    const { manager, wakes } = createManager({ status: { type: "idle" }, messages }, "ses-idle-unread")
    const task = createRunningTask("ses-idle-unread", { startedAt: longAgo, progress: { toolCalls: 1, lastUpdate: longAgo } })
    manager["tasks"].set(task.id, task)

    // when
    await poll(manager, 2)
    const toldUnread = wakes.length
    readable = true
    await poll(manager, 2)
    await manager.shutdown()

    // then
    expect(toldUnread).toBe(0)
    expect(wakes.map((wake) => wake.notification.split("\n")[1])).toEqual(["[BACKGROUND TASK SILENT]"])
  })

  test("#given a silent child whose session read never answers #when polled #then another child still completes in the same round", async () => {
    // given
    const longAgo = new Date(Date.now() - 3 * 3_600_000)
    const over = { startedAt: longAgo, progress: { toolCalls: 1, lastUpdate: longAgo } }
    const answer = [
      { info: { id: "msg_1", role: "user", time: { created: longAgo.getTime() + 10 } }, parts: [{ type: "text", text: "Review the diff" }] },
      {
        info: { id: "msg_2", role: "assistant", parentID: "msg_1", finish: "stop", time: { created: longAgo.getTime() + 20, completed: longAgo.getTime() + 30 } },
        parts: [{ type: "text", text: "The diff looks right" }],
      },
    ]
    const { manager, wakes } = createManager(
      { status: { type: "busy" }, session: () => new Promise(() => {}), messages: answer },
      "ses-hangs",
      { staleTimeoutMs: 60_000 },
    )
    const silent = createRunningTask("ses-hangs", over)
    const finished = createRunningTask("ses-finished", over)
    manager["tasks"].set(silent.id, silent)
    manager["tasks"].set(finished.id, finished)

    // when
    for (let round = 0; round < 3; round++) await manager["pollRunningTasks"].call(manager)
    const checking = manager["silentChildren"].checks.has(silent)
    const status = [silent.status, finished.status]
    await manager.shutdown()

    // then
    expect(checking).toBe(true)
    expect(status).toEqual(["running", "completed"])
    expect(wakes.map((wake) => wake.notification.split("\n")[1])).toEqual(["[BACKGROUND TASK COMPLETED]"])
  })

  test("#given a task launched with wake none #when its child parks #then the notice waits for the parent's next turn", async () => {
    // given
    const { manager, wakes } = createManager({ status: { type: "idle", paused: PARK } }, "ses-quiet")
    manager["tasks"].set("bg_quiet", createRunningTask("ses-quiet", { id: "bg_quiet", wake: "none" }))

    // when
    await poll(manager)
    await manager.shutdown()

    // then
    expect(wakes.map((wake) => wake.shouldReply)).toEqual([false])
  })

  test("#given a task whose result a person queued #when its child parks #then the parent is still woken, because only the result is queued", async () => {
    // given
    const { manager, wakes } = createManager({ status: { type: "idle", paused: PARK } }, "ses-parked-queued")
    const task = createRunningTask("ses-parked-queued", { resultWake: "queue" })
    manager["tasks"].set(task.id, task)

    // when
    await poll(manager)
    await manager.shutdown()

    // then
    expect(wakes.map((wake) => [wake.notification.split("\n")[1], wake.shouldReply])).toEqual([["[BACKGROUND TASK PAUSED]", true]])
  })

  test("#given a pause still draining its step #when polled #then nothing is told until it stops", async () => {
    // given
    const state = { status: { type: "busy", paused: { ...PARK, state: "pending" } } as Record<string, unknown> }
    const { manager, wakes } = createManager(state, "ses-draining")
    manager["tasks"].set("bg_draining", createRunningTask("ses-draining", { id: "bg_draining" }))

    // when
    await poll(manager)
    const whileDraining = wakes.length
    state.status = { type: "idle", paused: PARK }
    await poll(manager)
    await manager.shutdown()

    // then
    expect(whileDraining).toBe(0)
    expect(wakes).toHaveLength(1)
  })

  test("#given a resume handoff that starts while a pause is read and is released without taking over #when polled again #then the pause is announced once", async () => {
    // given
    const handoff = Promise.withResolvers<void>()
    let startHandoff = true
    const state = {
      status: { type: "idle", paused: PARK } as Record<string, unknown>,
      storedPause: () => {
        if (startHandoff) manager["resumeHandoffs"].set("ses-handoff", handoff.promise)
        return PARK
      },
    }
    const { manager, wakes } = createManager(state, "ses-handoff")
    manager["tasks"].set("bg_handoff", createRunningTask("ses-handoff", { id: "bg_handoff" }))

    // when the handoff is in progress during the first poll, then released
    await poll(manager)
    const duringHandoff = wakes.length
    startHandoff = false
    manager["resumeHandoffs"].delete("ses-handoff")
    handoff.resolve()
    await Promise.all([poll(manager), poll(manager)])
    await poll(manager)
    await manager.shutdown()

    // then
    expect(duringHandoff).toBe(0)
    expect(wakes.map((wake) => wake.notification.split("\n")[1])).toEqual(["[BACKGROUND TASK PAUSED]"])
  })

  test("#given a park #when polled #then a resubmit is offered only while its stored pause carries the evidence for one", async () => {
    // given
    const evidence = { retryUserID: "msg_retry", refusedAssistantID: "msg_refused" }
    const withEvidence = { ...PARK, error: { ...PARK.error, resubmissionEvidence: evidence } }
    const stored: Record<string, () => unknown> = {
      "first-step": () => withEvidence,
      "later-step": () => PARK,
      unreadable: () => { throw new Error("session.get failed") },
    }
    const notices: Record<string, string | undefined> = {}
    for (const [name, storedPause] of Object.entries(stored)) {
      const { manager, wakes } = createManager({ status: { type: "idle", paused: PARK }, storedPause }, `ses-${name}`)
      manager["tasks"].set(`bg_${name}`, createRunningTask(`ses-${name}`, { id: `bg_${name}` }))
      // when
      await poll(manager)
      await manager.shutdown()
      notices[name] = wakes[0]?.notification
    }

    // then
    for (const notice of Object.values(notices)) expect(notice).toContain("It unpauses on its own once that pool can route again.")
    expect(notices["first-step"]).toContain("resubmit: { provider, model, variant? }")
    expect(notices["first-step"]).not.toContain("background_cancel")
    // Without a resubmit, cancelling and relaunching is the only thing the parent can do besides waiting.
    for (const name of ["later-step", "unreadable"]) {
      expect(notices[name]).not.toContain("resubmit:")
      expect(notices[name]).toContain(`background_cancel(taskId="bg_${name}")`)
      // A new child on the same provider would wait for the same pool, and it has to be accepted before this one is cancelled.
      for (const provider of MODEL_PROVIDERS) expect(notices[name]?.split("background_cancel(")[0]).toContain(`provider="${provider}"`)
    }
  })

  test("#given a person's pause that replaces a park between the two reads of it #when polled #then nothing is told of the park, and the next poll announces the person's pause", async () => {
    // given
    const person = { at: PARK.at + 1, state: "paused", mode: "soft", source: { kind: "tui" } }
    const state = { status: { type: "idle", paused: PARK } as Record<string, unknown>, storedPause: () => person }
    const { manager, wakes } = createManager(state, "ses-replaced")
    const task = createRunningTask("ses-replaced")
    manager["tasks"].set(task.id, task)

    // when
    await poll(manager)
    const whileReplaced = wakes.length
    state.status = { type: "idle", paused: person }
    await poll(manager, 2)
    await manager.shutdown()

    // then
    expect(whileReplaced).toBe(0)
    expect(wakes).toHaveLength(1)
    expect(wakes[0]?.notification).toContain("Paused by: a person")
    expect(wakes[0]?.notification).not.toContain("background_cancel")
  })

  test("#given a park that is lifted between the two reads of it #when polled #then nothing is told of it, nor of its end once the child is busy", async () => {
    // given
    const state = { status: { type: "idle", paused: PARK } as Record<string, unknown>, storedPause: () => undefined }
    const { manager, wakes } = createManager(state, "ses-lifted")
    const task = createRunningTask("ses-lifted")
    manager["tasks"].set(task.id, task)

    // when
    await poll(manager)
    const whileLifted = wakes.length
    state.status = { type: "busy" }
    await poll(manager, 2)
    await manager.shutdown()

    // then
    expect(whileLifted).toBe(0)
    expect(wakes).toEqual([])
    expect(task.status).toBe("running")
  })

  test("#given a park whose session is answered with an error and no session #when polled #then the park is still announced", async () => {
    // given
    const session = () => ({ error: { name: "UnknownError" }, response: { status: 500 } })
    const { manager, wakes } = createManager({ status: { type: "idle", paused: PARK }, session }, "ses-no-session")
    manager["tasks"].set("bg_no_session", createRunningTask("ses-no-session", { id: "bg_no_session" }))

    // when
    await poll(manager, 2)
    await manager.shutdown()

    // then
    expect(wakes).toHaveLength(1)
    expect(wakes[0]?.notification).toContain("[BACKGROUND TASK PAUSED]")
  })

  test("#given a recovery pause #when polled #then a resendable one says to resubmit, and one with no evidence ends the task", async () => {
    // given
    const source = { kind: "api", client: "parked-child-recovery" }
    // The pause as session.status() reports it: a resendable recovery keeps its refusal record, minus the engine-only evidence.
    // One with no evidence is final, like an outcome-unknown recovery: it ends the task (manager.errored-child.test.ts).
    const pauses = {
      "never-dispatched": { ...PARK, source, recovery: "never-dispatched" },
      "no-evidence": { ...PARK, source, recovery: "never-dispatched", error: undefined },
    }
    const notices: Record<string, string | undefined> = {}
    const statuses: Record<string, string> = {}
    for (const [name, paused] of Object.entries(pauses)) {
      const { manager, wakes } = createManager({ status: { type: "idle", paused } }, `ses-${name}`)
      const task = createRunningTask(`ses-${name}`, { id: `bg_${name}` })
      manager["tasks"].set(task.id, task)
      // when
      await poll(manager)
      await manager.shutdown()
      notices[name] = wakes[0]?.notification
      statuses[name] = task.status
    }

    // then
    expect(notices["never-dispatched"]).toContain("resubmit: { provider, model, variant? }")
    expect(notices["never-dispatched"]).toContain("for a route other than openai/gpt-6.2-sol")
    expect(notices["never-dispatched"]).not.toContain("relaunch")
    expect(statuses["never-dispatched"]).toBe("running")
    expect(statuses["no-evidence"]).toBe("error")
  })
})

/** Sends session.idle and waits until its handler has held the child, completed it, or found no output. */
async function idle(manager: BackgroundManager, sessionID: string): Promise<void> {
  const settled = Promise.withResolvers<void>()
  const validate = manager["validateSessionHasOutput"].bind(manager)
  manager["validateSessionHasOutput"] = async (...args: Parameters<typeof validate>) => {
    const valid = await validate(...args)
    if (!valid) settled.resolve()
    return valid
  }
  const complete = manager["tryCompleteTask"].bind(manager)
  manager["tryCompleteTask"] = async (...args: Parameters<typeof complete>) => {
    settled.resolve()
    return complete(...args)
  }
  const held = (manager as unknown as Record<string, unknown>)["completionHeldForPoll"]
  if (typeof held === "function") {
    const hold = held.bind(manager) as (id: string) => Promise<boolean>
    ;(manager as unknown as Record<string, unknown>)["completionHeldForPoll"] = async (id: string) => {
      const result = await hold(id)
      if (result) settled.resolve()
      return result
    }
  }
  manager.handleEvent({ type: "session.idle", properties: { sessionID } })
  const timeout = setTimeout(() => settled.reject(new Error("the idle handler neither held nor completed the child")), 5_000)
  try {
    await settled.promise
  } finally {
    clearTimeout(timeout)
  }
}

describe("a child paused by a person, a tool or its parent", () => {
  const sources = [
    ["a tool", { kind: "tool", sessionID: "ses_coordinator", tool: "vibeterm_pause_turn" }, "the vibeterm_pause_turn tool, called from session ses_coordinator"],
    ["the user", { kind: "tui" }, "a person"],
    ["its parent", { kind: "tool", sessionID: "parent-session", tool: "vibeterm_pause_turn" }, "your session (vibeterm_pause_turn)"],
  ] as const
  const cases = sources.flatMap(([name, source, by]) => (["pending", "paused"] as const).map((state) => [name, state, source, by] as const))

  test.each(cases)("#given a pause by %s, still %s, after some output #when session.idle arrives and the poll runs #then the parent gets PAUSED and the task keeps running", async (_name, pauseState, source, by) => {
    // given
    const sessionID = `ses-paused-${source.kind}-${"sessionID" in source ? source.sessionID : "user"}-${pauseState}`
    const started = Date.now() - 60_000
    const paused = { at: started + 50, state: pauseState, mode: "soft", source, reason: "Stopping for a moment" }
    const messages = [
      { info: { id: "msg_1", role: "user", time: { created: started + 10 } }, parts: [{ type: "text", text: "Review the diff" }] },
      {
        info: { id: "msg_2", role: "assistant", parentID: "msg_1", finish: "tool-calls", time: { created: started + 20, completed: started + 30 } },
        parts: [
          { type: "text", text: "Reading the first file" },
          { type: "tool", tool: "read", state: { status: "completed", input: {}, output: "file contents" } },
        ],
      },
    ]
    const { manager, wakes, aborted } = createManager({ status: { type: "idle", paused }, storedPause: () => paused, messages }, sessionID)
    const task = createRunningTask(sessionID, { startedAt: new Date(started), progress: { toolCalls: 1, lastUpdate: new Date(started + 30) } })
    manager["tasks"].set(task.id, task)

    // when
    await idle(manager, sessionID)
    await poll(manager, 2)
    const status = task.status
    const abortedBeforeShutdown = [...aborted]
    await manager.shutdown()

    // then
    expect(status).toBe("running")
    expect(abortedBeforeShutdown).toEqual([])
    expect(wakes.map((wake) => wake.notification).filter((text) => text.includes("[BACKGROUND TASK COMPLETED]"))).toEqual([])
    expect(wakes).toHaveLength(1)
    expect(wakes[0]?.notification).toContain("[BACKGROUND TASK PAUSED]")
    expect(wakes[0]?.notification).toContain(`Paused by: ${by}`)
    expect(wakes[0]?.notification).toContain("Stopping for a moment")
  })
})

describe("a child unpaused mid-turn, before it turns busy", () => {
  const runs = [["a first run", false], ["a resumed child", true]] as const
  const routes = ["the poll", "session.idle"] as const
  const cases = runs.flatMap(([name, resumed]) => routes.map((route) => [name, route, resumed] as const))

  test.each(cases)("#given %s paused after a tool step #when it is unpaused and %s sees it idle before it turns busy #then it is not reported COMPLETED or aborted, and completes on its answer", async (_name, route, resumed) => {
    // given
    const sessionID = `ses-unpaused-mid-turn-${resumed}-${route.replace(".", "-")}`
    const started = Date.now() - 60_000
    const pause = { at: started + 50, state: "paused", mode: "soft", source: { kind: "tui" }, reason: "Stopping for a moment" }
    const earlier = [
      { info: { id: "msg_0a", role: "user", time: { created: started - 20_000 } }, parts: [{ type: "text", text: "First task" }] },
      {
        info: { id: "msg_0b", role: "assistant", parentID: "msg_0a", finish: "stop", time: { created: started - 19_000, completed: started - 18_000 } },
        parts: [{ type: "text", text: "First task done" }],
      },
    ]
    const messages: unknown[] = [
      ...(resumed ? earlier : []),
      { info: { id: "msg_1", role: "user", time: { created: started + 10 } }, parts: [{ type: "text", text: "Review the diff" }] },
      {
        info: { id: "msg_2", role: "assistant", parentID: "msg_1", finish: "tool-calls", time: { created: started + 20, completed: started + 30 } },
        parts: [
          { type: "text", text: "Reading the first file" },
          { type: "tool", tool: "read", state: { status: "completed", input: {}, output: "file contents" } },
        ],
      },
    ]
    const state: { status: Record<string, unknown>; storedPause?: () => unknown; messages: unknown[] } = {
      status: { type: "idle", paused: pause },
      storedPause: () => pause,
      messages,
    }
    const { manager, wakes, aborted } = createManager(state, sessionID)
    const task = createRunningTask(sessionID, {
      startedAt: new Date(started),
      progress: { toolCalls: 1, lastUpdate: new Date(started + 30) },
      ...(resumed && { runOutputSince: started }),
    })
    manager["tasks"].set(task.id, task)
    await idle(manager, sessionID)
    await poll(manager, 1)
    const pausedNotices = wakes.filter((wake) => wake.notification.includes("[BACKGROUND TASK PAUSED]")).length

    // when
    state.status = { type: "idle" }
    state.storedPause = undefined
    if (route === "session.idle") await idle(manager, sessionID)
    await poll(manager, 3)
    const inGap = { status: task.status, aborted: [...aborted] }
    const completedInGap = wakes.filter((wake) => wake.notification.includes("[BACKGROUND TASK COMPLETED]")).length
    messages.push({
      info: { id: "msg_3", role: "assistant", parentID: "msg_1", finish: "stop", time: { created: started + 40, completed: started + 45 } },
      parts: [{ type: "text", text: "The diff looks right" }],
    })
    await poll(manager, 1)
    const finalStatus = task.status
    await manager.shutdown()

    // then
    expect(pausedNotices).toBe(1)
    expect(inGap).toEqual({ status: "running", aborted: [] })
    expect(completedInGap).toBe(0)
    expect(finalStatus).toBe("completed")
  })
})

describe("a child that turns busy between the poll's status read and its history read", () => {
  test.each([["a first run", false], ["a resumed child", true]] as const)("#given %s idle after a tool step #when its next step is stored after the poll read the idle status #then it is not reported COMPLETED or aborted", async (_name, resumed) => {
    // given
    const sessionID = `ses-busy-after-status-${resumed}`
    const started = Date.now() - 60_000
    const messages: unknown[] = [
      { info: { id: "msg_1", role: "user", time: { created: started + 10 } }, parts: [{ type: "text", text: "Review the diff" }] },
      {
        info: { id: "msg_2", role: "assistant", parentID: "msg_1", finish: "tool-calls", time: { created: started + 20, completed: started + 30 } },
        parts: [
          { type: "text", text: "Reading the first file" },
          { type: "tool", tool: "read", state: { status: "completed", input: {}, output: "file contents" } },
        ],
      },
    ]
    const runningStep = { info: { id: "msg_3", role: "assistant", parentID: "msg_1", time: { created: started + 40 } }, parts: [] }
    const state = {
      status: { type: "idle" },
      messages: () => {
        if (!messages.includes(runningStep)) messages.push(runningStep)
        return messages
      },
    }
    const { manager, wakes, aborted } = createManager(state, sessionID)
    const task = createRunningTask(sessionID, {
      startedAt: new Date(started),
      progress: { toolCalls: 1, lastUpdate: new Date(started + 30) },
      ...(resumed && { runOutputSince: started }),
    })
    manager["tasks"].set(task.id, task)

    // when
    await poll(manager, 1)
    const status = task.status
    const abortedBeforeShutdown = [...aborted]
    await manager.shutdown()

    // then
    expect(status).toBe("running")
    expect(abortedBeforeShutdown).toEqual([])
    expect(wakes.map((wake) => wake.notification).filter((text) => text.includes("[BACKGROUND TASK COMPLETED]"))).toEqual([])
  })
})

describe("a child whose pause ended, until it is seen running", () => {
  const started = Date.now() - 60_000
  const paused = (at: number, client?: string) => ({ at, state: "paused", mode: "soft", source: client ? { kind: "api", client } : { kind: "tui" } })
  const prompt = (id: string, after: number) => ({ info: { id, role: "user", time: { created: started + after } }, parts: [{ type: "text", text: "Review the diff" }] })
  const step = (id: string, parentID: string, after: number, finish: string) => ({
    info: { id, role: "assistant", parentID, finish, time: { created: started + after, completed: started + after + 5 } },
    parts: [{ type: "text", text: "The first file looks right" }],
  })
  const cutOff = [prompt("msg_1", 10), step("msg_2", "msg_1", 20, "tool-calls")]
  const answered = [...cutOff, step("msg_4", "msg_1", 40_000, "stop")]
  const heads = (wakes: readonly Wake[]) => wakes.map((wake) => wake.notification.split("\n")[1])
  const PAUSED = "[BACKGROUND TASK PAUSED]"
  const RESUMED = "[BACKGROUND TASK RESUMED]"

  async function pausedChild(sessionID: string, messages: unknown[]) {
    const state: { status: Record<string, unknown>; messages: unknown[]; statuses?: () => unknown; read?: () => unknown[]; storedPause?: () => unknown } =
      { status: { type: "idle", paused: paused(started + 50) }, messages }
    const rig = createManager({ get status() { return state.status }, statuses: () => state.statuses?.(), storedPause: () => (state.storedPause ? state.storedPause() : state.status.paused), messages: () => state.read?.() ?? state.messages }, sessionID)
    const task = createRunningTask(sessionID, { startedAt: new Date(started), runOutputSince: started })
    rig.manager["tasks"].set(task.id, task)
    await poll(rig.manager)
    expect(heads(rig.wakes)).toEqual([PAUSED])
    return { ...rig, state, task }
  }

  test("#given a slow start #when the unpaused child stays idle for many polls first #then its parent hears RESUMED only once it is busy", async () => {
    const { manager, wakes, aborted, state, task } = await pausedChild("ses-slow-start", cutOff)

    state.status = { type: "idle" }
    await poll(manager, UNANSWERED_PROMPT_IDLE_POLLS - 1)
    const whileIdle = { heads: heads(wakes), status: task.status, aborted: [...aborted] }
    state.status = { type: "busy" }
    await poll(manager, 2)
    await manager.shutdown()

    expect(whileIdle).toEqual({ heads: [PAUSED], status: "running", aborted: [] })
    expect(heads(wakes)).toEqual([PAUSED, RESUMED])
  })

  test("#given a failed step whose next try nothing takes up #when the child stays idle #then the run ends, and its parent hears of that only", async () => {
    const sessionID = "ses-try-lost"
    const state = { status: { type: "idle", paused: { ...paused(Date.now(), "step_failed"), reason: "The connection failed." } } as Record<string, unknown>, messages: cutOff }
    const { manager, wakes, told } = createManager(state, sessionID)
    const task = createRunningTask(sessionID, { startedAt: new Date(started), runOutputSince: started })
    manager["tasks"].set(task.id, task)
    await poll(manager)
    expect([task.pausedAt !== undefined, task.pauseReason]).toEqual([true, "The connection failed."])

    state.status = { type: "idle" }
    await poll(manager, UNANSWERED_PROMPT_IDLE_POLLS)
    await told(1)
    await manager.shutdown()

    expect(task.status).toBe("interrupt")
    expect(heads(wakes)).toEqual(["[BACKGROUND TASK INTERRUPTED]"])
  })

  test("#given a child that waits for a session slot after its unpause #when polled for longer than a slow start takes #then it is not ended, and RESUMED comes when it runs", async () => {
    const { manager, wakes, aborted, state, task } = await pausedChild("ses-slot-wait", cutOff)

    state.status = { type: "idle" }
    await poll(manager, UNANSWERED_PROMPT_IDLE_POLLS - 1)
    state.status = { type: "idle", paused: paused(started + 90, "vibeterm.start-queue") }
    await poll(manager, UNANSWERED_PROMPT_IDLE_POLLS + 5)
    state.status = { type: "idle" }
    await poll(manager, UNANSWERED_PROMPT_IDLE_POLLS - 1)
    const waiting = { heads: heads(wakes), status: task.status, aborted: [...aborted] }
    state.status = { type: "busy" }
    await poll(manager)
    await manager.shutdown()

    expect(waiting).toEqual({ heads: [PAUSED, PAUSED], status: "running", aborted: [] })
    expect(heads(wakes)).toEqual([PAUSED, PAUSED, RESUMED])
  })

  test("#given a prompt the pause held that has not started #when it is still waiting after the whole wait #then the run before it settles without an abort, and the prompt's answer is a result of its own", async () => {
    const sessionID = "ses-held-prompt"
    const held = [...cutOff, prompt("msg_3", 60)]
    const { manager, wakes, aborted, told, state, task } = await pausedChild(sessionID, held)

    state.status = { type: "idle" }
    await poll(manager, UNANSWERED_PROMPT_IDLE_POLLS - 1)
    const waiting = { heads: heads(wakes), status: task.status }
    await poll(manager)
    await told(2)
    const settled = { status: task.status, aborted: [...aborted] }

    const reopen = nextRun(manager)
    const answer = step("msg_4", "msg_3", 40_000, "stop")
    state.messages = [...held, answer]
    update(manager, sessionID, answer)
    await reopen
    await poll(manager)
    await told(3)
    await poll(manager, 2)
    await manager.shutdown()

    expect(waiting).toEqual({ heads: [PAUSED], status: "running" })
    expect(settled).toEqual({ status: "completed", aborted: [] })
    expect(heads(wakes)).toEqual([PAUSED, "[BACKGROUND TASK COMPLETED]", "[BACKGROUND TASK COMPLETED]"])
  })

  test("#given a subagent of its own still runs #when the unpaused child stays idle #then it is not ended before that one is gone for the whole wait", async () => {
    const { manager, wakes, state, task } = await pausedChild("ses-own-work", cutOff)
    const own = createRunningTask("ses-own-work-child", { parentSessionId: "ses-own-work" })
    manager["tasks"].set(own.id, own)
    manager["tasksByParentSession"].set("ses-own-work", new Set([own.id]))
    manager["taskRecovery"].owns = (sessionID) => sessionID !== own.sessionId

    state.status = { type: "idle" }
    await poll(manager, UNANSWERED_PROMPT_IDLE_POLLS + 5)
    const waiting = { heads: heads(wakes), status: task.status }
    own.status = "completed"
    await poll(manager)
    const rightAfter = task.status
    await poll(manager, UNANSWERED_PROMPT_IDLE_POLLS)
    const status = task.status
    await manager.shutdown()

    expect(waiting).toEqual({ heads: [PAUSED], status: "running" })
    expect([rightAfter, status]).toEqual(["running", "interrupt"])
  })

  test("#given a pause that is cleared without anything running the child in the middle of its turn #when it stayed idle over the whole wait #then the task ends as interrupted with that reason, never as RESUMED or COMPLETED, and the child is not aborted", async () => {
    const { manager, wakes, aborted, told, state, task } = await pausedChild("ses-nothing-runs", cutOff)

    state.status = { type: "idle" }
    await poll(manager, UNANSWERED_PROMPT_IDLE_POLLS - 1)
    const before = task.status
    await poll(manager)
    await told(2)
    const abortedByPoll = [...aborted]
    await manager.shutdown()

    expect(before).toBe("running")
    expect(abortedByPoll).toEqual([])
    expect(task.status).toBe("interrupt")
    expect(heads(wakes)).toEqual([PAUSED, "[BACKGROUND TASK INTERRUPTED]"])
    expect(wakes[1]?.notification).toContain(new Date(started + 50).toISOString())
    expect(wakes[1]?.notification).toContain("did not go on")
  })

  test("#given a child that wrote nothing before its pause was cleared #when it stays idle over the whole wait and answers after that #then the task stayed open and its parent gets the one result", async () => {
    const { manager, wakes, told, state, task } = await pausedChild("ses-wrote-nothing", [])

    state.status = { type: "idle" }
    await poll(manager, UNANSWERED_PROMPT_IDLE_POLLS + 5)
    const waiting = { heads: heads(wakes), status: task.status }
    state.messages = [prompt("msg_1", 10), step("msg_2", "msg_1", 40_000, "stop")]
    await poll(manager)
    await told(2)
    await manager.shutdown()

    expect(waiting).toEqual({ heads: [PAUSED], status: "running" })
    expect(heads(wakes)).toEqual([PAUSED, "[BACKGROUND TASK COMPLETED]"])
  })

  const running = { ...step("msg_4", "msg_1", 40_000, "stop"), info: { id: "msg_4", role: "assistant", parentID: "msg_1", time: { created: started + 40_000 } }, parts: [] }
  const update = (manager: BackgroundManager, sessionID: string, message: { info: object }) =>
    manager.handleEvent({ type: "message.updated", properties: { sessionID, info: { ...message.info, sessionID } } } as never)

  /** Resolves once an event of an ended child has been taken up as its next run. */
  const nextRun = (manager: BackgroundManager): Promise<void> => {
    const confirm = manager["confirmDirectChildTurn"].bind(manager)
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    manager["confirmDirectChildTurn"] = (...args) => {
      const confirming = confirm(...args)
      confirming.then(resolve, reject)
      return confirming
    }
    return promise
  }
  /** Runs the removal of an ended task, which its timer would do ten minutes later. */
  const removeEnded = (manager: BackgroundManager, task: BackgroundTask): void => {
    const timers = spyOn(globalThis, "setTimeout")
    manager["scheduleTaskRemoval"](task.id)
    const removal = timers.mock.calls.at(-1)?.[0]
    timers.mockRestore()
    if (typeof removal === "function") removal()
  }
  const begun = (text: string) => ({
    info: { id: "msg_2", role: "assistant", parentID: "msg_1", time: { created: started + 20 } },
    parts: text ? [{ type: "text", text }] : [],
  })
  const finishedInPlace = { ...step("msg_2", "msg_1", 20, "stop"), info: { ...step("msg_2", "msg_1", 20, "stop").info, time: { created: started + 20, completed: started + 40_000 } } }

  test("#given a child whose only step has started and is still empty #when it stays idle over the whole wait and that step finishes in place #then the task stayed open and its parent gets the one result", async () => {
    const sessionID = "ses-empty-step"
    const { manager, wakes, told, state, task } = await pausedChild(sessionID, [prompt("msg_1", 10), begun("")])
    state.status = { type: "idle" }
    await poll(manager, UNANSWERED_PROMPT_IDLE_POLLS + 5)
    const waiting = { heads: heads(wakes), status: task.status }

    state.messages = [prompt("msg_1", 10), finishedInPlace]
    update(manager, sessionID, finishedInPlace)
    await poll(manager)
    await told(2)
    update(manager, sessionID, finishedInPlace)
    await poll(manager, 2)
    await manager.shutdown()

    expect(waiting).toEqual({ heads: [PAUSED], status: "running" })
    expect(heads(wakes)).toEqual([PAUSED, "[BACKGROUND TASK COMPLETED]"])
  })

  test("#given a run ended at a step with some text that had not finished #when that step is stored again, then finishes in place, then is stored once more #then its parent gets the late result once", async () => {
    const sessionID = "ses-unfinished-step"
    const { manager, wakes, told, state, task } = await pausedChild(sessionID, [prompt("msg_1", 10), begun("The first file")])
    state.status = { type: "idle" }
    await poll(manager, UNANSWERED_PROMPT_IDLE_POLLS)
    await told(2)
    const ended = task.status
    update(manager, sessionID, begun("The first file"))
    const afterSameStep = manager["directChildTurns"].has(task)

    const reopen = nextRun(manager)
    state.messages = [prompt("msg_1", 10), finishedInPlace]
    update(manager, sessionID, finishedInPlace)
    await reopen
    await poll(manager)
    await told(3)
    update(manager, sessionID, finishedInPlace)
    const afterResult = manager["directChildTurns"].has(task)
    await poll(manager, 2)
    await manager.shutdown()

    expect({ ended, afterSameStep, afterResult }).toEqual({ ended: "interrupt", afterSameStep: false, afterResult: false })
    expect(heads(wakes)).toEqual([PAUSED, "[BACKGROUND TASK INTERRUPTED]", "[BACKGROUND TASK COMPLETED]"])
  })

  test("#given a person queued the result of a run that was then given up #when the child goes on after all #then the late result is queued too", async () => {
    const sessionID = "ses-late-answer-queued"
    const { manager, wakes, told, state, task } = await pausedChild(sessionID, cutOff)
    task.resultWake = "queue"
    state.status = { type: "idle" }
    await poll(manager, UNANSWERED_PROMPT_IDLE_POLLS)
    await told(2)
    const reopen = nextRun(manager)
    state.messages = answered
    update(manager, sessionID, answered[2]!)
    await reopen
    await poll(manager)
    await told(3)
    await manager.shutdown()

    expect(heads(wakes)).toEqual([PAUSED, "[BACKGROUND TASK INTERRUPTED]", "[BACKGROUND TASK COMPLETED]"])
    expect(wakes.map((wake) => wake.shouldReply)).toEqual([true, false, false])
  })

  test("#given a run ended because nothing went on #when the child goes on with its first prompt long after, and its old step is only stored again before that #then the late answer reaches the parent once, as a result", async () => {
    const sessionID = "ses-late-answer"
    const { manager, wakes, told, state, task } = await pausedChild(sessionID, cutOff)
    state.status = { type: "idle" }
    await poll(manager, UNANSWERED_PROMPT_IDLE_POLLS)
    await told(2)
    const ended = task.status

    update(manager, sessionID, cutOff[1]!)
    const afterOldStep = manager["directChildTurns"].has(task)
    removeEnded(manager, task)
    const known = manager["tasks"].has(task.id) && manager["completionTimers"].has(task.id)
    const reopen = nextRun(manager)

    state.messages = [...cutOff, running]
    state.status = { type: "busy" }
    update(manager, sessionID, running)
    await reopen
    const reopened = task.status
    state.messages = answered
    state.status = { type: "idle" }
    update(manager, sessionID, answered[2]!)
    await poll(manager)
    await told(3)
    await poll(manager, 2)
    await manager.shutdown()

    expect({ ended, afterOldStep, known, reopened }).toEqual({ ended: "interrupt", afterOldStep: false, known: true, reopened: "running" })
    expect(task.status).toBe("completed")
    expect(heads(wakes)).toEqual([PAUSED, "[BACKGROUND TASK INTERRUPTED]", "[BACKGROUND TASK COMPLETED]"])
  })

  test.each([
    ["within the day", 0],
    ["over a day later", 25 * 3_600_000],
  ])("#given a late step whose run is still being recorded #when the ended task's removal is due %s #then the task is kept and its parent gets the one result", async (_name, age) => {
    const sessionID = `ses-removal-in-confirmation-${age}`
    const { manager, wakes, told, state, task } = await pausedChild(sessionID, cutOff)
    state.status = { type: "idle" }
    await poll(manager, UNANSWERED_PROMPT_IDLE_POLLS)
    await told(2)
    task.completedAt = new Date(Date.now() - age)

    const identity = manager["taskRecovery"].ownerIdentity.bind(manager["taskRecovery"])
    const asked = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    manager["taskRecovery"].ownerIdentity = async () => {
      asked.resolve()
      await release.promise
      return identity()
    }
    const reopen = nextRun(manager)
    state.messages = answered
    update(manager, sessionID, answered[2]!)
    await asked.promise
    removeEnded(manager, task)
    const known = manager["tasks"].has(task.id)
    release.resolve()
    await reopen
    await poll(manager)
    await told(3)
    await manager.shutdown()

    expect(known).toBe(true)
    expect(heads(wakes)).toEqual([PAUSED, "[BACKGROUND TASK INTERRUPTED]", "[BACKGROUND TASK COMPLETED]"])
  })

  test("#given a late answer whose run cannot be recorded #when it arrives #then its parent still gets it", async () => {
    const sessionID = "ses-record-fails"
    const { manager, wakes, told, state } = await pausedChild(sessionID, cutOff)
    state.status = { type: "idle" }
    await poll(manager, UNANSWERED_PROMPT_IDLE_POLLS)
    await told(2)

    manager["taskRecovery"].ownerIdentity = async () => { throw new Error("no space left on device") }
    const reopen = nextRun(manager).catch(() => {})
    state.messages = answered
    update(manager, sessionID, answered[2]!)
    await reopen
    await poll(manager)
    await told(3)
    await manager.shutdown()

    expect(heads(wakes)).toEqual([PAUSED, "[BACKGROUND TASK INTERRUPTED]", "[BACKGROUND TASK COMPLETED]"])
  })

  test("#given a late answer whose record is stored although storing it reports a failure #when the answer is reported #then the record is settled, so that the next opencode does not call the run interrupted", async () => {
    const sessionID = "ses-record-stored-then-fails"
    const { manager, wakes, told, state, task } = await pausedChild(sessionID, cutOff)
    state.status = { type: "idle" }
    await poll(manager, UNANSWERED_PROMPT_IDLE_POLLS)
    await told(2)

    const store = manager["taskRunRecovery"]["store"]
    const write = store.write.bind(store)
    let failures = 0
    store.write = (record) => {
      write(record)
      // The directory sync comes after the rename that publishes the record.
      if (failures++ === 0) throw new Error("EIO: i/o error, fsync")
    }
    const reopen = nextRun(manager)
    state.messages = answered
    update(manager, sessionID, answered[2]!)
    await reopen
    const stored = store.read("parent-session", task.runId!)
    await poll(manager)
    await told(3)
    const reported = store.read("parent-session", task.runId!)
    await manager.shutdown()

    expect(stored).toMatchObject({ taskId: task.id, childSessionId: sessionID })
    expect(stored?.terminal).toBeUndefined()
    expect(reported?.terminal?.notification).toContain("[BACKGROUND TASK COMPLETED]")
    expect(heads(wakes)).toEqual([PAUSED, "[BACKGROUND TASK INTERRUPTED]", "[BACKGROUND TASK COMPLETED]"])
  })

  test("#given a run ended because nothing went on over a day ago #when its removal is due #then it is dropped", async () => {
    const { manager, told, state, task } = await pausedChild("ses-given-up-long-ago", cutOff)
    state.status = { type: "idle" }
    await poll(manager, UNANSWERED_PROMPT_IDLE_POLLS)
    await told(2)
    task.completedAt = new Date(Date.now() - 25 * 3_600_000)
    removeEnded(manager, task)
    const known = manager["tasks"].has(task.id)
    await manager.shutdown()

    expect(known).toBe(false)
  })

  test("#given the child starts during the last history read, which does not show it yet #when it finishes later #then the task was not interrupted and its parent gets the one result", async () => {
    const sessionID = "ses-starts-in-last-read"
    const { manager, wakes, aborted, told, state, task } = await pausedChild(sessionID, cutOff)
    state.status = { type: "idle" }
    await poll(manager, UNANSWERED_PROMPT_IDLE_POLLS - 1)
    let reads = 0
    state.read = () => {
      const seen = state.messages
      if (++reads === 2) {
        state.messages = [...cutOff, running]
        state.status = { type: "busy" }
        update(manager, sessionID, running)
      }
      return seen
    }
    await poll(manager)
    const atLastLook = { reads, status: task.status, heads: heads(wakes), aborted: [...aborted] }
    state.messages = answered
    state.status = { type: "idle" }
    update(manager, sessionID, answered[2]!)
    await poll(manager)
    await told(2)
    await poll(manager, 2)
    await manager.shutdown()

    expect(atLastLook).toEqual({ reads: 2, status: "running", heads: [PAUSED], aborted: [] })
    expect(heads(wakes)).toEqual([PAUSED, "[BACKGROUND TASK COMPLETED]"])
  })

  test("#given a pause that is over before it could be announced follows the first one #when the child runs #then its parent still hears RESUMED", async () => {
    const { manager, wakes, state } = await pausedChild("ses-second-pause-unannounced", cutOff)
    state.status = { type: "idle" }
    await poll(manager)
    // The stored pause is the first one, so this park counts as replaced and is not announced.
    state.status = { type: "idle", paused: { ...PARK, at: started + 90 } }
    state.storedPause = () => paused(started + 50)
    await poll(manager)
    state.status = { type: "busy" }
    await poll(manager)
    await manager.shutdown()

    expect(heads(wakes)).toEqual([PAUSED, RESUMED])
  })

  const refusedStep = (at: number) => paused(at, "vibeterm-cyber-escalation")

  test("#given a passing pause between an announced one and the run #when the child runs #then its parent hears RESUMED once and nothing of the passing one", async () => {
    const { manager, wakes, state } = await pausedChild("ses-passing-between", cutOff)
    for (const status of [{ type: "idle" }, { type: "idle", paused: refusedStep(Date.now()) }, { type: "busy" }]) {
      state.status = status
      await poll(manager, 2)
    }
    await manager.shutdown()

    expect(heads(wakes)).toEqual([PAUSED, RESUMED])
  })

  test("#given a child Vibeterm pauses to repeat a refused step #when it runs again #then its parent hears nothing, but it does of such a pause left behind", async () => {
    const state = { status: { type: "idle", paused: refusedStep(Date.now()) } as Record<string, unknown> }
    const { manager, wakes } = createManager(state, "ses-refused-step")
    const task = createRunningTask("ses-refused-step")
    manager["tasks"].set(task.id, task)
    await poll(manager, 2)
    state.status = { type: "busy" }
    await poll(manager, 2)
    const whilePassing = heads(wakes)
    state.status = { type: "idle", paused: refusedStep(Date.now() - 10 * 60_000) }
    await poll(manager, 2)
    await manager.shutdown()

    expect(whilePassing).toEqual([])
    expect(heads(wakes)).toEqual([PAUSED])
  })

  test("#given a passing pause that is lifted without anything running the child in the middle of its turn #when it stayed idle over the whole wait #then the task ends as interrupted, not as COMPLETED", async () => {
    const at = Date.now()
    const state = { status: { type: "idle", paused: refusedStep(at) } as Record<string, unknown>, messages: cutOff }
    const { manager, wakes, told } = createManager(state, "ses-passing-nothing-runs")
    const task = createRunningTask("ses-passing-nothing-runs", { startedAt: new Date(started), runOutputSince: started })
    manager["tasks"].set(task.id, task)
    await poll(manager)
    state.status = { type: "idle" }
    await poll(manager, UNANSWERED_PROMPT_IDLE_POLLS)
    await told(1)
    await manager.shutdown()

    expect(task.status).toBe("interrupt")
    expect(heads(wakes)).toEqual(["[BACKGROUND TASK INTERRUPTED]"])
    expect(wakes[0]?.notification).toContain(new Date(at).toISOString())
  })

  test("#given the child starts while the poll that would end it reads its history #when that poll goes on #then it is neither ended nor aborted", async () => {
    const { manager, wakes, aborted, state, task } = await pausedChild("ses-starts-late", cutOff)
    state.status = { type: "idle" }
    await poll(manager, UNANSWERED_PROMPT_IDLE_POLLS - 1)

    const read = manager["readChildHistory"].bind(manager)
    manager["readChildHistory"] = async (sessionID) => {
      const history = await read(sessionID)
      state.status = { type: "busy" }
      return history
    }
    await poll(manager)
    const atStart = { heads: heads(wakes), status: task.status, aborted: [...aborted] }
    await poll(manager)
    await manager.shutdown()

    expect(atStart).toEqual({ heads: [PAUSED], status: "running", aborted: [] })
    expect(heads(wakes)).toEqual([PAUSED, RESUMED])
  })

  test.each([
    ["a prompt is stored", { messages: [...cutOff, prompt("msg_3", 40_000)] }, UNANSWERED_PROMPT_IDLE_POLLS - 1, "running", []],
    ["the child starts and finishes", { messages: answered }, 1, "completed", ["[BACKGROUND TASK COMPLETED]"]],
  ] as const)("#given %s during the last status request, which answers idle #when polls go on #then the task is not interrupted and the child is not aborted", async (name, change, polls, expected, results) => {
    const { manager, wakes, aborted, told, state, task } = await pausedChild(`ses-last-look-${name.length}`, cutOff)
    state.status = { type: "idle" }
    await poll(manager, UNANSWERED_PROMPT_IDLE_POLLS - 1)

    let requests = 0
    state.statuses = () => {
      // The poll's own read is the first one, the last look before the end the second.
      if (++requests === 2) state.messages = [...change.messages]
      return undefined
    }
    await poll(manager)
    const atLastLook = { requests, status: task.status, heads: heads(wakes), aborted: [...aborted] }
    await poll(manager, polls)
    await told(1 + results.length)
    const status = task.status
    await manager.shutdown()

    expect(atLastLook).toEqual({ requests: 2, status: "running", heads: [PAUSED], aborted: [] })
    expect(status).toBe(expected)
    expect(heads(wakes)).toEqual([PAUSED, ...results])
  })

  test.each(["status", "history"] as const)("#given the last read of the %s fails #when the poll would end the child #then the task stays open and its wait starts over", async (failing) => {
    const { manager, wakes, aborted, told, state, task } = await pausedChild(`ses-last-look-fails-${failing}`, cutOff)
    state.status = { type: "idle" }
    await poll(manager, UNANSWERED_PROMPT_IDLE_POLLS - 1)

    let requests = 0
    const lastLook = () => {
      if (++requests === 2) throw new Error("database is locked")
    }
    if (failing === "status") state.statuses = lastLook
    else state.read = () => (lastLook(), state.messages)
    await poll(manager)
    const atLastLook = { requests, status: task.status }
    await poll(manager, UNANSWERED_PROMPT_IDLE_POLLS - 1)
    const beforeNextLook = task.status
    await poll(manager)
    await told(2)
    const abortedByPoll = [...aborted]
    await manager.shutdown()

    expect(atLastLook).toEqual({ requests: 2, status: "running" })
    expect([beforeNextLook, task.status]).toEqual(["running", "interrupt"])
    expect(heads(wakes)).toEqual([PAUSED, "[BACKGROUND TASK INTERRUPTED]"])
    expect(abortedByPoll).toEqual([])
  })

  test("#given a child paused after its answer #when the pause ends and nothing is left to run #then its result is reported without RESUMED", async () => {
    const { manager, wakes, told, state } = await pausedChild("ses-answered", [prompt("msg_1", 10), step("msg_2", "msg_1", 20, "stop")])

    state.status = { type: "idle" }
    await poll(manager)
    await told(2)
    await manager.shutdown()

    expect(heads(wakes)).toEqual([PAUSED, "[BACKGROUND TASK COMPLETED]"])
  })
})
