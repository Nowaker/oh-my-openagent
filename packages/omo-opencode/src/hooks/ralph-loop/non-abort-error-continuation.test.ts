/// <reference types="bun-types" />
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRalphLoopHook } from "./index"
import { clearState, writeState } from "./storage"
import { ULTRAWORK_VERIFICATION_PROMISE } from "./constants"
import { DEFAULT_PROMPT_ASYNC_POST_DISPATCH_HOLD_MS } from "../shared/prompt-async-gate"

describe("ralph-loop non-abort error continuation", () => {
  const testDirectory = join(tmpdir(), `ralph-loop-non-abort-error-${Date.now()}`)
  let promptCalls: Array<{ sessionID: string; text: string }>
  let messagesCalls: Array<{ sessionID: string }>
  let syncPromptCalls: number

  beforeEach(() => {
    promptCalls = []
    messagesCalls = []
    syncPromptCalls = 0
    mkdirSync(testDirectory, { recursive: true })
    clearState(testDirectory)
  })

  afterEach(() => {
    expect(syncPromptCalls).toBe(0)
    clearState(testDirectory)
    if (existsSync(testDirectory)) {
      rmSync(testDirectory, { recursive: true, force: true })
    }
  })

  async function failSyncPrompt(): Promise<never> {
    syncPromptCalls += 1
    throw new Error("Ralph Loop runtime-error continuation must use promptAsync")
  }

  test.each([
    { source: "read", parentID: "session-123", age: 1, mode: "oracle", complete: false },
    { source: "tool_result", parentID: "session-123", age: 1, mode: "oracle", complete: false },
    { source: "text", parentID: "session-123", age: 1, mode: "oracle", complete: false },
    { source: "task", parentID: "different-parent", age: 1, mode: "oracle", complete: false },
    { source: "task", parentID: "session-123", age: -1, mode: "oracle", complete: false },
    { source: "task", parentID: "session-123", age: 1, mode: "explore", complete: false },
    { source: "task", parentID: "session-123", age: 1, mode: "oracle", complete: true },
    { source: "background_output", parentID: "session-123", age: 1, mode: "oracle", complete: true },
  ].flatMap((fixture) => (["session.error", "session.idle"] as const).map((type) => ({ ...fixture, type }))))(
    "recovers only authenticated Oracle evidence on $type: $source/$parentID/$age/$mode", async ({
    source, parentID, age, mode, complete, type,
  }) => {
    // given
    const startedAt = Date.now() - 1000
    const promise = `<promise>${ULTRAWORK_VERIFICATION_PROMISE}</promise>`
    const output = source === "background_output"
      ? `Task Result\n\nSession ID: ses_oracle\n\n---\n\n${promise}`
      : `Agent: Oracle\n${promise}\n<task_metadata>\nsession_id: ses_oracle\n</task_metadata>`
    const part = source === "text" || source === "tool_result"
      ? { type: source, text: output }
      : { type: "tool", tool: source, state: { status: "completed", output, time: { end: startedAt + 2 } } }
    const hook = createRalphLoopHook({
      directory: testDirectory,
      client: { session: {
        get: async () => ({ data: { id: "ses_oracle", parentID, time: { created: startedAt + age } } }),
        messages: async ({ path }: { path: { id: string } }) => ({
          data: path.id === "ses_oracle"
            ? [{ info: { role: "assistant", sessionID: "ses_oracle", mode }, parts: [{ type: "text", text: promise }] }]
            : [{ info: { role: "assistant" }, parts: [part] }],
        }),
      } },
    } as never, { idleSettleMs: 0 })
    writeState(testDirectory, {
      active: true, iteration: 1, prompt: "Keep working", session_id: "session-123",
      started_at: new Date(startedAt).toISOString(), completion_promise: ULTRAWORK_VERIFICATION_PROMISE,
      verification_pending: true, verification_attempt_id: "attempt", verification_attempt_started_at: startedAt,
    })

    // when
    await hook.event({ event: {
      type, properties: { sessionID: "session-123", error: { name: "RuntimeError" } },
    } })

    // then
    if (complete) {
      expect(hook.getState()).toBeNull()
    } else {
      expect(hook.getState()?.verification_pending).toBe(true)
    }
  })

  test("continues immediately after non-abort session error", async () => {
    // given - an active Ralph Loop receives a recoverable command error
    const hook = createRalphLoopHook(
      {
        directory: testDirectory,
        project: testDirectory,
        worktree: testDirectory,
        serverUrl: "http://localhost:4096",
        $: async () => ({}),
        client: {
          session: {
            messages: async (options: { path: { id: string } }) => {
              messagesCalls.push({ sessionID: options.path.id })
              return { data: [] }
            },
            promptAsync: async (options: {
              path: { id: string }
              body: { parts: Array<{ type: string; text: string }> }
            }) => {
              promptCalls.push({
                sessionID: options.path.id,
                text: options.body.parts[0]?.text ?? "",
              })
              return {}
            },
            prompt: failSyncPrompt,
          },
          tui: {
            showToast: async () => ({}),
          },
        },
      } as never,
      { idleSettleMs: 0 },
    )

    hook.startLoop("session-123", "Keep working", {
      messageCountAtStart: 0,
      maxIterations: 5,
    })

    await hook.event({
      event: {
        type: "session.error",
        properties: {
          sessionID: "session-123",
          error: { name: "CommandFailedError" },
        },
      },
    })

    // then - the loop should continue without waiting for a later idle event
    expect(promptCalls).toHaveLength(1)
    expect(promptCalls[0]?.sessionID).toBe("session-123")
    expect(promptCalls[0]?.text).toContain("Keep working")
    expect(messagesCalls.length).toBeGreaterThan(0)
    expect(hook.getState()?.iteration).toBe(2)
  })
  test("continues ultrawork loop immediately after non-abort session error", async () => {
    // given - an active ULW Loop receives a recoverable runtime error
    const hook = createRalphLoopHook(
      {
        directory: testDirectory,
        project: testDirectory,
        worktree: testDirectory,
        serverUrl: "http://localhost:4096",
        $: async () => ({}),
        client: {
          session: {
            messages: async (options: { path: { id: string } }) => {
              messagesCalls.push({ sessionID: options.path.id })
              return { data: [] }
            },
            promptAsync: async (options: {
              path: { id: string }
              body: { parts: Array<{ type: string; text: string }> }
            }) => {
              promptCalls.push({
                sessionID: options.path.id,
                text: options.body.parts[0]?.text ?? "",
              })
              return {}
            },
            prompt: failSyncPrompt,
          },
          tui: {
            showToast: async () => ({}),
          },
        },
      } as never,
      { idleSettleMs: 0 },
    )

    hook.startLoop("session-123", "Keep ultraworking", {
      messageCountAtStart: 0,
      maxIterations: 5,
      ultrawork: true,
    })

    await hook.event({
      event: {
        type: "session.error",
        properties: {
          sessionID: "session-123",
          error: { name: "RuntimeError" },
        },
      },
    })

    // then - the ULW continuation preserves the user's loop prompt
    expect(promptCalls).toHaveLength(1)
    expect(promptCalls[0]?.sessionID).toBe("session-123")
    expect(promptCalls[0]?.text).toContain("Keep ultraworking")
    expect(hook.getState()?.iteration).toBe(2)
  })

  test("continues runtime retry after activity is followed by immediate real idle", async () => {
    // given - an active loop retries a recoverable runtime error
    const originalDateNow = Date.now
    let currentNow = originalDateNow()
    Date.now = () => currentNow
    const hook = createRalphLoopHook(
      {
        directory: testDirectory,
        project: testDirectory,
        worktree: testDirectory,
        serverUrl: "http://localhost:4096",
        $: async () => ({}),
        client: {
          session: {
            messages: async (options: { path: { id: string } }) => {
              messagesCalls.push({ sessionID: options.path.id })
              return { data: [] }
            },
            promptAsync: async (options: {
              path: { id: string }
              body: { parts: Array<{ type: string; text: string }> }
            }) => {
              promptCalls.push({
                sessionID: options.path.id,
                text: options.body.parts[0]?.text ?? "",
              })
              return {}
            },
            prompt: failSyncPrompt,
          },
          tui: {
            showToast: async () => ({}),
          },
        },
      } as never,
      { idleSettleMs: 0 },
    )

    try {
      hook.startLoop("session-123", "Keep working", {
        messageCountAtStart: 0,
        maxIterations: 5,
      })

      await hook.event({
        event: {
          type: "session.error",
          properties: {
            sessionID: "session-123",
            error: { name: "RuntimeError" },
          },
        },
      })

      // when - retried-run activity is followed by an immediate real idle
      await hook.event({
        event: {
          type: "message.part.delta",
          properties: {
            sessionID: "session-123",
            messageID: "msg-1",
            partID: "part-1",
            field: "text",
            delta: "working",
          },
        },
      })
      await hook.event({
        event: { type: "session.idle", properties: { sessionID: "session-123" } },
      })

      // then - real activity clears stale-idle suppression and allows the next iteration
      expect(promptCalls).toHaveLength(2)
      expect(hook.getState()?.iteration).toBe(3)
    } finally {
      Date.now = originalDateNow
    }
  })

  test("continues after retry run activity when no stale idle arrived", async () => {
    // given - an active loop retries a recoverable runtime error
    const originalDateNow = Date.now
    let currentNow = originalDateNow()
    Date.now = () => currentNow
    const hook = createRalphLoopHook(
      {
        directory: testDirectory,
        project: testDirectory,
        worktree: testDirectory,
        serverUrl: "http://localhost:4096",
        $: async () => ({}),
        client: {
          session: {
            messages: async (options: { path: { id: string } }) => {
              messagesCalls.push({ sessionID: options.path.id })
              return { data: [] }
            },
            promptAsync: async (options: {
              path: { id: string }
              body: { parts: Array<{ type: string; text: string }> }
            }) => {
              promptCalls.push({
                sessionID: options.path.id,
                text: options.body.parts[0]?.text ?? "",
              })
              return {}
            },
            prompt: failSyncPrompt,
          },
          tui: {
            showToast: async () => ({}),
          },
        },
      } as never,
      { idleSettleMs: 0 },
    )

    try {
      hook.startLoop("session-123", "Keep working", {
        messageCountAtStart: 0,
        maxIterations: 5,
      })

      await hook.event({
        event: {
          type: "session.error",
          properties: {
            sessionID: "session-123",
            error: { name: "RuntimeError" },
          },
        },
      })

      // when - retried-run activity is followed by an idle after the hold expires
      await hook.event({
        event: {
          type: "message.part.delta",
          properties: {
            sessionID: "session-123",
            messageID: "msg-1",
            partID: "part-1",
            field: "text",
            delta: "working",
          },
        },
      })
      currentNow += DEFAULT_PROMPT_ASYNC_POST_DISPATCH_HOLD_MS + 1
      await hook.event({
        event: { type: "session.idle", properties: { sessionID: "session-123" } },
      })

      // then - the later real idle is allowed to continue the loop
      expect(promptCalls).toHaveLength(2)
      expect(hook.getState()?.iteration).toBe(3)
    } finally {
      Date.now = originalDateNow
    }
  })

  test("continues after retry run activity from legacy message.part.updated part session id", async () => {
    // given - an active loop retries a recoverable runtime error
    const originalDateNow = Date.now
    let currentNow = originalDateNow()
    Date.now = () => currentNow
    const hook = createRalphLoopHook(
      {
        directory: testDirectory,
        project: testDirectory,
        worktree: testDirectory,
        serverUrl: "http://localhost:4096",
        $: async () => ({}),
        client: {
          session: {
            messages: async (options: { path: { id: string } }) => {
              messagesCalls.push({ sessionID: options.path.id })
              return { data: [] }
            },
            promptAsync: async (options: {
              path: { id: string }
              body: { parts: Array<{ type: string; text: string }> }
            }) => {
              promptCalls.push({
                sessionID: options.path.id,
                text: options.body.parts[0]?.text ?? "",
              })
              return {}
            },
            prompt: failSyncPrompt,
          },
          tui: {
            showToast: async () => ({}),
          },
        },
      } as never,
      { idleSettleMs: 0 },
    )

    try {
      hook.startLoop("session-123", "Keep working", {
        messageCountAtStart: 0,
        maxIterations: 5,
      })

      await hook.event({
        event: {
          type: "session.error",
          properties: {
            sessionID: "session-123",
            error: { name: "RuntimeError" },
          },
        },
      })

      // when - legacy retried-run activity is followed by an idle after the hold expires
      await hook.event({
        event: {
          type: "message.part.updated",
          properties: {
            part: {
              id: "part-1",
              messageID: "msg-1",
              sessionID: "session-123",
              type: "text",
              text: "working",
            },
          },
        },
      })
      currentNow += DEFAULT_PROMPT_ASYNC_POST_DISPATCH_HOLD_MS + 1
      await hook.event({
        event: { type: "session.idle", properties: { sessionID: "session-123" } },
      })

      // then - the later real idle is allowed to continue the loop
      expect(promptCalls).toHaveLength(2)
      expect(hook.getState()?.iteration).toBe(3)
    } finally {
      Date.now = originalDateNow
    }
  })

  test("skips immediate runtime retry while background tasks are running", async () => {
    // given - an active loop owns running background work
    const hook = createRalphLoopHook(
      {
        directory: testDirectory,
        project: testDirectory,
        worktree: testDirectory,
        serverUrl: "http://localhost:4096",
        $: async () => ({}),
        client: {
          session: {
            messages: async (options: { path: { id: string } }) => {
              messagesCalls.push({ sessionID: options.path.id })
              return { data: [] }
            },
            promptAsync: async (options: {
              path: { id: string }
              body: { parts: Array<{ type: string; text: string }> }
            }) => {
              promptCalls.push({
                sessionID: options.path.id,
                text: options.body.parts[0]?.text ?? "",
              })
              return {}
            },
            prompt: failSyncPrompt,
          },
          tui: {
            showToast: async () => ({}),
          },
        },
      } as never,
      {
        idleSettleMs: 0,
        backgroundManager: {
          getTasksByParentSession: (sessionID: string) => (sessionID === "session-123" ? [{ status: "running" }] : []),
        },
      },
    )

    hook.startLoop("session-123", "Keep working", {
      messageCountAtStart: 0,
      maxIterations: 5,
    })

    // when - the same session reports a recoverable runtime error
    await hook.event({
      event: {
        type: "session.error",
        properties: {
          sessionID: "session-123",
          error: { name: "RuntimeError" },
        },
      },
    })

    // then - Ralph waits for background work instead of starting overlapping continuation
    expect(promptCalls).toHaveLength(0)
    expect(hook.getState()?.iteration).toBe(1)
  })

  test("stops retrying runtime errors after max iterations", async () => {
    // given - an active Ralph Loop has one retry remaining
    const hook = createRalphLoopHook(
      {
        directory: testDirectory,
        project: testDirectory,
        worktree: testDirectory,
        serverUrl: "http://localhost:4096",
        $: async () => ({}),
        client: {
          session: {
            messages: async (options: { path: { id: string } }) => {
              messagesCalls.push({ sessionID: options.path.id })
              return { data: [] }
            },
            promptAsync: async (options: {
              path: { id: string }
              body: { parts: Array<{ type: string; text: string }> }
            }) => {
              promptCalls.push({
                sessionID: options.path.id,
                text: options.body.parts[0]?.text ?? "",
              })
              return {}
            },
            prompt: failSyncPrompt,
          },
          tui: {
            showToast: async () => ({}),
          },
        },
      } as never,
      { idleSettleMs: 0 },
    )

    hook.startLoop("session-123", "Keep working", {
      messageCountAtStart: 0,
      maxIterations: 2,
    })

    // when - the first runtime error consumes the final allowed attempt
    await hook.event({
      event: {
        type: "session.error",
        properties: {
          sessionID: "session-123",
          error: { name: "RuntimeError" },
        },
      },
    })

    // when - another runtime error arrives after the retry budget is exhausted
    await hook.event({
      event: {
        type: "session.error",
        properties: {
          sessionID: "session-123",
          error: { name: "RuntimeError" },
        },
      },
    })

    // then - the loop does not exceed the configured retry count
    expect(promptCalls).toHaveLength(1)
    expect(hook.getState()).toBeNull()
  })
})
