/// <reference types="bun-types" />

import { describe, expect, it } from "bun:test"

import { handleSessionIdle } from "./idle-event"
import type { SessionStateStore } from "./session-state"
import type { ContinuationProgressUpdate, SessionState } from "./types"

function createStateStore(): {
  store: SessionStateStore
  resetCalls: string[]
  trackCalls: string[]
  state: SessionState
} {
  const state: SessionState = {
    stagnationCount: 0,
    consecutiveFailures: 0,
  }
  const resetCalls: string[] = []
  const trackCalls: string[] = []
  const progressUpdate: ContinuationProgressUpdate = {
    previousStagnationCount: 0,
    stagnationCount: 0,
    hasProgressed: false,
    progressSource: "none",
  }

  return {
    resetCalls,
    trackCalls,
    state,
    store: {
      getState: () => state,
      getExistingState: () => state,
      startPruneInterval: () => {},
      trackContinuationProgress: (sessionID: string) => {
        trackCalls.push(sessionID)
        return progressUpdate
      },
      previewContinuationProgress: () => ({ update: progressUpdate, blockReason: state.continuationBlockReason }),
      resetContinuationProgress: (sessionID: string) => {
        resetCalls.push(sessionID)
      },
      cancelCountdown: () => {
        if (state.countdownTimer) {
          clearTimeout(state.countdownTimer)
          state.countdownTimer = undefined
        }
        if (state.countdownInterval) {
          clearInterval(state.countdownInterval)
          state.countdownInterval = undefined
        }
        state.countdownStartedAt = undefined
        state.inFlight = false
      },
      cleanup: () => {},
      cancelAllCountdowns: () => {},
      shutdown: () => {},
    },
  }
}

describe("handleSessionIdle", () => {
  it("resets continuation progress once when todos are empty", async () => {
    // given
    const sessionID = "ses_empty_todos"
    const { store, resetCalls } = createStateStore()
    const ctx = {
      client: {
        session: {
          messages: async () => ({ data: [] }),
          todo: async () => ({ data: [] }),
        },
      },
      directory: "/tmp/test",
    }

    // when
    await handleSessionIdle({
      ctx: ctx as never,
      sessionID,
      sessionStateStore: store,
    })

    // then
    expect(resetCalls).toEqual([sessionID])
  })

  it("resets continuation progress once when every todo is complete", async () => {
    // given
    const sessionID = "ses_completed_todos"
    const { store, resetCalls } = createStateStore()
    const ctx = {
      client: {
        session: {
          messages: async () => ({ data: [] }),
          todo: async () => ({
            data: [
              { id: "todo-1", content: "Ship", status: "completed", priority: "high" },
              { id: "todo-2", content: "Verify", status: "completed", priority: "medium" },
            ],
          }),
        },
      },
      directory: "/tmp/test",
    }

    // when
    await handleSessionIdle({
      ctx: ctx as never,
      sessionID,
      sessionStateStore: store,
    })

    // then
    expect(resetCalls).toEqual([sessionID])
  })

  it("does not re-enter the injection path on subsequent idle events once all todos are complete (#4013 P0.1)", async () => {
    // given
    const sessionID = "ses_stop_flag"
    const { store, resetCalls, trackCalls, state } = createStateStore()
    const completedTodos = [{ id: "todo-1", content: "Ship", status: "completed", priority: "high" }]
    const ctx = {
      client: {
        session: {
          messages: async () => ({ data: [] }),
          todo: async () => ({ data: completedTodos }),
        },
      },
      directory: "/tmp/test",
    }

    // when — first idle: detects incompleteCount === 0, sets the stop flag
    await handleSessionIdle({ ctx: ctx as never, sessionID, sessionStateStore: store })

    // sanity: stop flag was set and reset was called
    expect(state.allTodosCompletedAt).toBeGreaterThan(0)
    expect(resetCalls).toHaveLength(1)

    // when — second idle: stop flag already set, must bail out immediately
    await handleSessionIdle({ ctx: ctx as never, sessionID, sessionStateStore: store })

    // then: trackContinuationProgress was never called (injection path never reached)
    expect(trackCalls).toHaveLength(0)
    // reset is still called only once (from the first idle)
    expect(resetCalls).toHaveLength(1)
  })

  it("skips todo continuation when the previous internal continuation has only an empty unknown assistant turn", async () => {
    // given
    const sessionID = "ses_internal_noop_tail"
    const { store, trackCalls, state } = createStateStore()
    const ctx = {
      client: {
        session: {
          messages: async () => ({
            data: [
              {
                info: { role: "user" },
                parts: [{ type: "text", text: "continue\n<!-- OMO_INTERNAL_INITIATOR -->", synthetic: true }],
              },
              {
                info: { role: "assistant", finish: "unknown", time: { completed: Date.now() } },
                parts: [{ type: "step-start" }, { type: "step-finish", reason: "unknown" }],
              },
            ],
          }),
          todo: async () => ({
            data: [{ id: "todo-1", content: "Finish init-deep", status: "pending", priority: "high" }],
          }),
        },
      },
      directory: "/tmp/test",
    }

    try {
      // when
      await handleSessionIdle({
        ctx: ctx as never,
        sessionID,
        sessionStateStore: store,
      })

      // then
      expect(trackCalls).toEqual([])
      expect(state.countdownStartedAt).toBeUndefined()
    } finally {
      store.cancelCountdown(sessionID)
    }
  })

  it("#given the user rejected a permission and the turn ended on it #when the session goes idle with open todos #then no continuation is started", async () => {
    // given
    const sessionID = "ses_rejected_permission"
    const { store, trackCalls, state } = createStateStore()
    const ctx = {
      client: {
        session: {
          messages: async () => ({
            data: [
              { info: { role: "user" }, parts: [{ type: "text", text: "Clean up the build directory" }] },
              {
                info: { role: "assistant", finish: "tool-calls", time: { completed: Date.now() } },
                parts: [
                  {
                    type: "tool",
                    tool: "bash",
                    state: { status: "error", error: "The user rejected permission to use this specific tool call." },
                  },
                ],
              },
            ],
          }),
          todo: async () => ({
            data: [{ id: "todo-1", content: "Clean up the build directory", status: "in_progress", priority: "high" }],
          }),
        },
      },
      directory: "/tmp/test",
    }

    try {
      // when
      await handleSessionIdle({ ctx: ctx as never, sessionID, sessionStateStore: store })

      // then
      expect(trackCalls).toEqual([])
      expect(state.countdownStartedAt).toBeUndefined()
    } finally {
      store.cancelCountdown(sessionID)
    }
  })

  it("#given the user pressed ESC during a subtask command and the turn ended on it #when the session goes idle with open todos #then no continuation is started", async () => {
    // given
    const sessionID = "ses_cancelled_subtask"
    const { store, trackCalls, state } = createStateStore()
    const ctx = {
      client: {
        session: {
          messages: async () => ({
            data: [
              { info: { role: "user" }, parts: [{ type: "text", text: "/review" }] },
              {
                info: { role: "assistant", finish: "tool-calls", time: { completed: Date.now() } },
                parts: [{ type: "tool", tool: "task", state: { status: "error", error: "Cancelled" } }],
              },
            ],
          }),
          todo: async () => ({
            data: [{ id: "todo-1", content: "Review the diff", status: "in_progress", priority: "high" }],
          }),
        },
      },
      directory: "/tmp/test",
    }

    try {
      // when
      await handleSessionIdle({ ctx: ctx as never, sessionID, sessionStateStore: store })

      // then
      expect(trackCalls).toEqual([])
      expect(state.countdownStartedAt).toBeUndefined()
    } finally {
      store.cancelCountdown(sessionID)
    }
  })

  it("skips todo continuation when session messages cannot be inspected", async () => {
    // given
    const sessionID = "ses_messages_fetch_fails"
    const { store, trackCalls, state } = createStateStore()
    const ctx = {
      client: {
        session: {
          messages: async () => {
            throw new Error("message endpoint failed")
          },
          todo: async () => ({
            data: [{ id: "todo-1", content: "Finish init-deep", status: "pending", priority: "high" }],
          }),
        },
      },
      directory: "/tmp/test",
    }

    try {
      // when
      await handleSessionIdle({
        ctx: ctx as never,
        sessionID,
        sessionStateStore: store,
      })

      // then
      expect(trackCalls).toEqual([])
      expect(state.countdownStartedAt).toBeUndefined()
    } finally {
      store.cancelCountdown(sessionID)
    }
  })

  it("#given an aborted answer further back than one page #when the session goes idle with open todos #then it is found page by page and no continuation starts", async () => {
    // given
    const sessionID = "ses_long_history"
    const { store, trackCalls, state } = createStateStore()
    const id = (index: number) => `msg_${String(index).padStart(5, "0")}`
    const rows = Array.from({ length: 5_000 }, (_, index) =>
      index < 4_880
        ? { info: { id: id(index), role: "assistant", agent: "sisyphus", finish: "stop", time: { completed: 1 } }, parts: [{ type: "text", text: "done" }] }
        : index === 4_880
          ? { info: { id: id(index), role: "assistant", agent: "sisyphus", error: { name: "MessageAbortedError" }, time: { completed: 1 } }, parts: [] }
          : { info: { id: id(index), role: "user" }, parts: [{ type: "text", text: "notice\n<!-- OMO_INTERNAL_INITIATOR -->", synthetic: true }] },
    )
    const requests: Array<{ limit?: number; before?: string }> = []
    const ctx = {
      client: {
        session: {
          messages: async ({ query }: { query: { limit?: number; before?: string } }) => {
            requests.push({ limit: query.limit, before: query.before })
            const end = query.before === undefined ? rows.length : rows.findIndex(({ info }) => info.id === query.before)
            const start = Math.max(0, end - (query.limit ?? rows.length))
            return { data: rows.slice(start, end), response: { headers: new Headers({ "x-next-cursor": id(start) }) } }
          },
          todo: async () => ({
            data: [{ id: "todo-1", content: "Finish init-deep", status: "pending", priority: "high" }],
          }),
        },
      },
      directory: "/tmp/test",
    }

    try {
      // when
      await handleSessionIdle({ ctx: ctx as never, sessionID, sessionStateStore: store })

      // then
      expect(requests).toEqual([
        { limit: 50, before: undefined },
        { limit: 50, before: id(4_950) },
        { limit: 50, before: id(4_900) },
      ])
      expect(trackCalls).toEqual([])
      expect(state.countdownStartedAt).toBeUndefined()
    } finally {
      store.cancelCountdown(sessionID)
    }
  })
})
