declare const require: (name: string) => any
const { describe, test, expect, beforeEach, afterEach, spyOn } = require("bun:test")

import { __resetTimingConfig, __setTimingConfig } from "./timing"

function createArgs() {
  return {
    description: "cleanup case",
    prompt: "run",
    category: "unspecified-low",
    run_in_background: false,
    load_skills: [],
    command: undefined,
  }
}

function createToolContext(aborted = false) {
  const controller = new AbortController()
  if (aborted) {
    controller.abort()
  }

  return {
    sessionID: "parent-session",
    messageID: "parent-message",
    agent: "test-agent",
    abort: controller.signal,
    metadata: () => Promise.resolve(),
  }
}

function createParentContext() {
  return {
    sessionID: "parent-session",
    messageID: "parent-message",
    model: "gpt-test",
    agent: "test-agent",
  }
}

/** `syncPollTimeoutMs` for a wait that polls once: its time runs out as that poll asks for the status. */
const ONE_POLL_MS = 60_000
async function withOnePoll<T>(status: () => Promise<unknown>, run: (status: () => Promise<unknown>) => Promise<T>): Promise<T> {
  let now = Date.now()
  const clock = spyOn(Date, "now").mockImplementation(() => now)
  try {
    return await run(async () => {
      now += ONE_POLL_MS
      return await status()
    })
  } finally {
    clock.mockRestore()
  }
}

describe("executeUnstableAgentTask cleanup", () => {
  beforeEach(() => {
    __setTimingConfig({
      POLL_INTERVAL_MS: 10,
      MIN_STABILITY_TIME_MS: 0,
      STABILITY_POLLS_REQUIRED: 1,
      WAIT_FOR_SESSION_TIMEOUT_MS: 100,
      WAIT_FOR_SESSION_INTERVAL_MS: 10,
    })
  })

  afterEach(() => {
    __resetTimingConfig()
  })

  test("cancels launched task when parent aborts during monitoring", async () => {
    // given
    const { executeUnstableAgentTask } = require("./unstable-agent-task")
    const cancelCalls: Array<{ taskId: string; options?: Record<string, unknown> }> = []

    const mockManager = {
      launch: async () => ({ id: "bg_abort_monitoring", sessionId: "ses_abort_monitoring", status: "running" }),
      getTask: () => ({ id: "bg_abort_monitoring", sessionId: "ses_abort_monitoring", status: "running" }),
      cancelTask: async (taskId: string, options?: Record<string, unknown>) => {
        cancelCalls.push({ taskId, options })
        return true
      },
    }

    // when
    const result = await executeUnstableAgentTask(
      createArgs(),
      createToolContext(true),
      {
        manager: mockManager,
        client: {
          session: {
            status: async () => ({ data: {} }),
            messages: async () => ({ data: [] }),
          },
        },
      },
      createParentContext(),
      "test-agent",
      undefined,
      undefined,
      "gpt-test",
    )

    // then
    expect(result).toContain("Task aborted (was running in background mode).")
    expect(cancelCalls).toHaveLength(1)
    expect(cancelCalls[0]?.taskId).toBe("bg_abort_monitoring")
  })

  test("leaves the launched task running when the monitored timeout budget is exhausted", async () => {
    // given
    const { executeUnstableAgentTask } = require("./unstable-agent-task")
    const cancelCalls: Array<{ taskId: string; options?: Record<string, unknown> }> = []

    const mockManager = {
      launch: async () => ({ id: "bg_timeout_cleanup", sessionId: "ses_timeout_cleanup", status: "running" }),
      getTask: () => ({ id: "bg_timeout_cleanup", sessionId: "ses_timeout_cleanup", status: "running" }),
      cancelTask: async (taskId: string, options?: Record<string, unknown>) => {
        cancelCalls.push({ taskId, options })
        return true
      },
    }

    // when
    const result = await executeUnstableAgentTask(
      createArgs(),
      createToolContext(),
      {
        manager: mockManager,
        client: {
          session: {
            status: async () => ({ data: { ses_timeout_cleanup: { type: "busy" } } }),
            messages: async () => ({ data: [] }),
          },
        },
        syncPollTimeoutMs: 1,
      },
      createParentContext(),
      "test-agent",
      undefined,
      undefined,
      "gpt-test",
    )

    // then
    expect(result).toContain("SUPERVISED TASK CONTINUES IN THE BACKGROUND")
    expect(result).toContain("background_task_id: bg_timeout_cleanup")
    expect(cancelCalls).toEqual([])
  })

  test.each([
    ["that has not started in time", { status: "pending" }, async () => ({ data: {} }), "has not started"],
    [
      "whose status cannot be read",
      { status: "running", sessionId: "ses_goes_on" },
      async () => {
        throw new Error("database is locked")
      },
      "database is locked",
    ],
  ])(
    "leaves a task %s running and says so",
    async (_name: string, state: object, status: () => Promise<unknown>, why: string) => {
      // given
      const { executeUnstableAgentTask } = require("./unstable-agent-task")
      const task = { id: "bg_goes_on", ...state }
      let cancelled = 0

      // when
      const result = await executeUnstableAgentTask(
        createArgs(),
        createToolContext(),
        {
          manager: { launch: async () => task, getTask: () => task, cancelTask: async () => (++cancelled, true) },
          client: { session: { status, messages: async () => ({ data: [] }) } },
        },
        createParentContext(),
        "test-agent",
        undefined,
        undefined,
        "gpt-test",
      )

      // then
      expect(result).toContain("SUPERVISED TASK CONTINUES IN THE BACKGROUND")
      expect(result).toContain(why)
      expect(result).toContain("background_task_id: bg_goes_on")
      expect(cancelled).toBe(0)
    },
  )

  test("returns the result of a child that finishes just as the time runs out", async () => {
    // given
    const { executeUnstableAgentTask } = require("./unstable-agent-task")
    __setTimingConfig({ STABILITY_POLLS_REQUIRED: 1_000 })
    const task = { id: "bg_just_done", sessionId: "ses_just_done", status: "running" }
    const answer = {
      info: { id: "msg_2", role: "assistant", finish: "stop", time: { created: 2, completed: 3 } },
      parts: [{ type: "text", text: "THE_ANSWER" }],
    }

    // when
    const result = await withOnePoll(
      async () => ({ data: {} }),
      (status) =>
        executeUnstableAgentTask(
          createArgs(),
          createToolContext(),
          {
            manager: { launch: async () => task, getTask: () => task },
            client: { session: { status, messages: async () => ({ data: [answer] }) } },
            syncPollTimeoutMs: ONE_POLL_MS,
          },
          createParentContext(),
          "test-agent",
          undefined,
          undefined,
          "gpt-test",
        ),
    )

    // then
    expect(result).toContain("SUPERVISED TASK COMPLETED SUCCESSFULLY")
    expect(result).toContain("THE_ANSWER")
  })

  test("cancels launched task when parent aborts while waiting for session start", async () => {
    // given
    const { executeUnstableAgentTask } = require("./unstable-agent-task")
    const cancelCalls: Array<{ taskId: string; options?: Record<string, unknown> }> = []

    const mockManager = {
      launch: async () => ({ id: "bg_wait_abort", status: "pending" }),
      getTask: () => ({ id: "bg_wait_abort", status: "pending" }),
      cancelTask: async (taskId: string, options?: Record<string, unknown>) => {
        cancelCalls.push({ taskId, options })
        return true
      },
    }

    // when
    const result = await executeUnstableAgentTask(
      createArgs(),
      createToolContext(true),
      {
        manager: mockManager,
        client: {
          session: {
            status: async () => ({ data: {} }),
            messages: async () => ({ data: [] }),
          },
        },
      },
      createParentContext(),
      "test-agent",
      undefined,
      undefined,
      "gpt-test",
    )

    // then
    expect(result).toContain("Task aborted while waiting for session to start.")
    expect(cancelCalls).toHaveLength(1)
    expect(cancelCalls[0]?.taskId).toBe("bg_wait_abort")
  })

  /** Runs the wait on a manager and engine that record what the call does with the task and its notice. */
  async function monitor(input: {
    task: { id: string; sessionId: string; status: string; error?: string }
    status?: () => Promise<unknown>
    messages?: (request?: { query?: unknown }) => Promise<unknown>
    manager?: object
    abort?: AbortSignal
    syncPollTimeoutMs?: number
  }) {
    const { executeUnstableAgentTask } = require("./unstable-agent-task")
    const cancelled: string[] = []
    const result: string = await executeUnstableAgentTask(
      createArgs(),
      { ...createToolContext(), ...(input.abort ? { abort: input.abort } : {}) },
      {
        manager: {
          launch: async () => input.task,
          getTask: () => input.task,
          cancelTask: async (taskId: string) => {
            cancelled.push(taskId)
            input.task.status = "cancelled"
            return true
          },
          ...input.manager,
        },
        client: {
          session: {
            status: input.status ?? (async () => ({ data: {} })),
            messages: input.messages ?? (async () => ({ data: [ANSWER] })),
          },
        },
        syncPollTimeoutMs: input.syncPollTimeoutMs ?? 5_000,
      },
      createParentContext(),
      "test-agent",
      undefined,
      undefined,
      "gpt-test",
    )
    return { result, cancelled }
  }
  const ANSWER = {
    info: { id: "msg_2", role: "assistant", finish: "stop", time: { created: 2, completed: 3 } },
    parts: [{ type: "text", text: "THE_ANSWER" }],
  }
  const running = () => ({ id: "bg_1", sessionId: "ses_1", status: "running" })

  test("cancels the task when the abort comes during the last read before the time is up", async () => {
    const call = new AbortController()
    const status = async () => {
      call.abort()
      return { data: { ses_1: { type: "busy" } } }
    }
    const { result, cancelled } = await withOnePoll(status, (status) =>
      monitor({ task: running(), status, abort: call.signal, syncPollTimeoutMs: ONE_POLL_MS }),
    )
    expect(result).toContain("Task aborted")
    expect(cancelled).toEqual(["bg_1"])
  })

  test.each([
    ["the poll's read", (query: unknown) => query !== undefined, true],
    ["the last read, for the result", (query: unknown) => query === undefined, false],
  ] as const)("reports a failure that comes during %s, not the answer", async (_name, isThatRead, onePoll) => {
    const task: { id: string; sessionId: string; status: string; error?: string } = running()
    const messages = async (request?: { query?: unknown }) => {
      if (isThatRead(request?.query)) Object.assign(task, { status: "error", error: "quota exceeded" })
      return { data: [ANSWER] }
    }
    const { result } = onePoll
      ? await withOnePoll(
          async () => ({ data: {} }),
          (status) => monitor({ task, messages, status, syncPollTimeoutMs: ONE_POLL_MS }),
        )
      : await monitor({ task, messages })
    expect(result).toContain("SUPERVISED TASK FAILED (error)")
    expect(result).toContain("quota exceeded")
  })

  test.each(["running", "completed"])(
    "does not take a child's turn for its answer while a subagent of its own still runs (task %s)",
    async (status) => {
      const { result, cancelled } = await monitor({
        task: { ...running(), status },
        manager: { hasActiveChildTasks: () => true },
        syncPollTimeoutMs: 50,
      })
      expect(result).toContain("CONTINUES IN THE BACKGROUND")
      expect(cancelled).toEqual([])
    },
  )

  test.each(["running", "completed"])("waits on when a subagent of the child's own starts during the last read (task %s)", async (status) => {
    let active = false
    let finalReads = 0
    const messages = async (request?: { query?: unknown }) => {
      if (request?.query === undefined) active = ++finalReads === 1
      else if (finalReads > 0) active = false
      return { data: [ANSWER] }
    }
    const { result } = await monitor({ task: { ...running(), status }, messages, manager: { hasActiveChildTasks: () => active } })
    expect(result).toContain("THE_ANSWER")
    expect(finalReads).toBe(2)
  })
})
