import { describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PluginInput } from "@opencode-ai/plugin"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { disposeCreatedHooks } from "../../create-hooks"
import { createModelFallbackContinuationController } from "../../plugin/event-model-fallback-state"
import { createInternalAgentContinuationTextPart } from "../../shared/internal-initiator-marker"
import { createAbortSessionRequest } from "../runtime-fallback/auto-retry-abort"
import { releaseAllPromptAsyncReservationsForTesting } from "../shared/prompt-async-gate"
import { createGoalController } from "./controller"
import { createGoalHook } from "./index"

function makePluginInput(): PluginInput {
  return {
    directory: mkdtempSync(join(tmpdir(), "goal-hook-")),
    client: {
      session: {
        messages: {
          create: async () => ({ id: "msg-1" }),
        },
      },
    },
  } as unknown as PluginInput
}

const USER_TURN = {
  info: { id: "msg_1", role: "user", time: { created: 1 } },
  parts: [{ type: "text", text: "Ship it" }],
}
/** The turn as stored after ESC during a tool, before the engine saves the abort: no completed time, the tool running. */
const STOPPING_TURN = {
  info: { id: "msg_2", role: "assistant", parentID: "msg_1", time: { created: 2 } },
  parts: [
    { type: "text", text: "Running the build" },
    { type: "tool", tool: "bash", state: { status: "running", input: {}, time: { start: 2 } } },
  ],
}
/** The same turn once the engine has saved the abort. */
const ABORTED_TURN = {
  info: {
    id: "msg_2",
    role: "assistant",
    parentID: "msg_1",
    time: { created: 2, completed: 3 },
    error: { name: "MessageAbortedError", data: { message: "The operation was aborted." } },
  },
  parts: [
    { type: "text", text: "Running the build" },
    {
      type: "tool",
      tool: "bash",
      state: {
        status: "error",
        input: {},
        error: "Tool execution aborted",
        metadata: { interrupted: true },
        time: { start: 2, end: 3 },
      },
    },
  ],
}

/** A turn that finished normally. */
const FINISHED_TURN = {
  info: { id: "msg_2", role: "assistant", parentID: "msg_1", finish: "stop", time: { created: 2, completed: 3 } },
  parts: [{ type: "text", text: "Done with step one" }],
}

/** A goal hook whose history reads return `historyAt(n)` for the n-th read; records each continuation sent. */
function goalHookWithReads(
  historyAt: (read: number, hook: ReturnType<typeof createGoalHook>) => unknown[],
  options: { readonly directory?: string; readonly status?: () => unknown; readonly send?: () => Promise<unknown> } = {},
) {
  const prompts: string[] = []
  /** The retries the hook scheduled, in order; a test runs each one itself. */
  const retries: Array<{ readonly delayMs: number; readonly run: () => Promise<void> }> = []
  /** The limits the hook read the last turn with. The gate's own reads, which carry a signal, are left out. */
  const limits: Array<number | undefined> = []
  let reads = 0
  let cancelledRetries = 0
  const ctx = {
    directory: options.directory ?? mkdtempSync(join(tmpdir(), "goal-hook-")),
    client: {
      session: {
        ...(options.status && { status: async () => ({ data: { s1: options.status?.() } }) }),
        messages: async (request: { query?: { limit?: number }; signal?: AbortSignal }) => {
          const limit = request.query?.limit
          if (request.signal === undefined) limits.push(limit)
          const history = historyAt(reads++, hook)
          return { data: limit === undefined ? history : history.slice(-limit) }
        },
        promptAsync: async (input: { path: { id: string } }) => {
          prompts.push(input.path.id)
          return options.send ? options.send() : {}
        },
      },
    },
  } as unknown as PluginInput
  const hook = createGoalHook(ctx, {
    projectDir: ctx.directory,
    scheduleRetry: (run, delayMs) => {
      retries.push({ delayMs, run })
      return () => {
        cancelledRetries++
      }
    },
  })
  return { hook, prompts, retries, limits, reads: () => reads, cancelledRetries: () => cancelledRetries }
}

describe("createGoalHook", () => {
  test("setGoal and getGoal round trip", () => {
    const ctx = makePluginInput()
    const hook = createGoalHook(ctx, { projectDir: ctx.directory })

    const goal = hook.setGoal("s1", "Ship it")

    expect(goal.objective).toBe("Ship it")
    expect(hook.getGoal("s1")?.objective).toBe("Ship it")
  })

  test("clearGoal removes goal", () => {
    const ctx = makePluginInput()
    const hook = createGoalHook(ctx, { projectDir: ctx.directory })
    hook.setGoal("s1", "Ship it")

    hook.clearGoal("s1")

    expect(hook.getGoal("s1")).toBeNull()
  })

  test("session.deleted clears goal", async () => {
    const ctx = makePluginInput()
    const hook = createGoalHook(ctx, { projectDir: ctx.directory })
    hook.setGoal("s1", "Ship it")

    await hook.event({ event: { type: "session.deleted", properties: { sessionID: "s1" } } })

    expect(hook.getGoal("s1")).toBeNull()
  })

  test("session.idle injects continuation for active goal", async () => {
    const ctx = makePluginInput()
    const hook = createGoalHook(ctx, { projectDir: ctx.directory })
    hook.setGoal("s1", "Ship it")

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

    // No crash; injection is best-effort.
    expect(hook.getGoal("s1")?.status).toBe("active")
  })

  test("session.idle skips paused goal", async () => {
    const ctx = makePluginInput()
    const hook = createGoalHook(ctx, { projectDir: ctx.directory })
    hook.setGoal("s1", "Ship it")
    hook.pauseGoal("s1")

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

    expect(hook.getGoal("s1")?.status).toBe("paused")
  })

  test("#given the user stopped the last turn with ESC #when the session goes idle with an active goal #then no continuation is sent", async () => {
    // given
    const prompts: string[] = []
    const ctx = {
      directory: mkdtempSync(join(tmpdir(), "goal-hook-")),
      client: {
        session: {
          messages: async () => ({
            data: [
              { info: { id: "msg_1", role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "Ship it" }] },
              {
                info: {
                  id: "msg_2",
                  role: "assistant",
                  parentID: "msg_1",
                  time: { created: 2, completed: 3 },
                  error: { name: "MessageAbortedError", data: { message: "The operation was aborted." } },
                },
                parts: [{ type: "text", text: "Half an answer" }],
              },
            ],
          }),
          promptAsync: async (input: { path: { id: string } }) => {
            prompts.push(input.path.id)
            return {}
          },
        },
      },
    } as unknown as PluginInput
    const hook = createGoalHook(ctx, { projectDir: ctx.directory })
    hook.setGoal("s1", "Ship it")

    // when
    await hook.event({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

    // then
    expect(prompts).toEqual([])
    expect(hook.getGoal("s1")?.status).toBe("active")
  })

  test("#given ESC during a tool, with the first read before the abort is saved and the next one after #when the session goes idle with an active goal #then no continuation is sent", async () => {
    // given
    const { hook, prompts, reads } = goalHookWithReads((read) => [USER_TURN, read === 0 ? STOPPING_TURN : ABORTED_TURN])
    hook.setGoal("s1", "Ship it")

    // when
    await hook.event({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

    // then
    expect(prompts).toEqual([])
    expect(reads()).toBeGreaterThan(0)
    expect(hook.getGoal("s1")?.status).toBe("active")
  })

  test("#given ESC during a tool whose abort is saved only after the gate's last read #when the session goes idle with an active goal #then no continuation is sent", async () => {
    // given
    const { hook, prompts } = goalHookWithReads(() => [USER_TURN, STOPPING_TURN])
    hook.setGoal("s1", "Ship it")

    // when
    await hook.event({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

    // then
    expect(prompts).toEqual([])
    expect(hook.getGoal("s1")?.status).toBe("active")
  })

  test("#given ESC during a tool whose abort is saved before the gate reads #when the session goes idle with an active goal #then no continuation is sent", async () => {
    // given
    const { hook, prompts } = goalHookWithReads(() => [USER_TURN, ABORTED_TURN])
    hook.setGoal("s1", "Ship it")

    // when
    await hook.event({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

    // then
    expect(prompts).toEqual([])
  })

  test.each([
    ["pauses", (hook: ReturnType<typeof createGoalHook>) => hook.pauseGoal("s1")],
    ["clears", (hook: ReturnType<typeof createGoalHook>) => hook.clearGoal("s1")],
  ] as const)(
    "#given the user %s the goal while the gate waits #when the gate goes to dispatch #then no continuation is sent",
    async (_name, act) => {
      // given
      const { hook, prompts } = goalHookWithReads((read, hook) => {
        if (read === 0) act(hook)
        return [USER_TURN, FINISHED_TURN]
      })
      hook.setGoal("s1", "Ship it")

      // when
      await hook.event({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

      // then
      expect(prompts).toEqual([])
    },
  )

  describe("an abort reported by session.error", () => {
    const abort = {
      type: "session.error",
      properties: { sessionID: "s1", error: { name: "MessageAbortedError", data: { message: "aborted" } } },
    }
    const idle = { type: "session.idle", properties: { sessionID: "s1" } }
    /** A user message as the engine reports it: message.updated without parts, then one event per part. */
    const stored = (parts: readonly Record<string, unknown>[], extra: Record<string, unknown> = {}) => [
      {
        type: "message.updated",
        properties: {
          sessionID: "s1",
          info: { id: "msg_9", sessionID: "s1", role: "user", time: { created: Date.now() + 1 }, ...extra },
        },
      },
      ...parts.map((part) => ({
        type: "message.part.updated",
        properties: { sessionID: "s1", part: { id: "prt_9", sessionID: "s1", messageID: "msg_9", ...part } },
      })),
    ]
    const written = { type: "text", text: "Carry on" }
    /** A text as Vibeterm's inbox delivers it, with its block in the metadata too. */
    const delivered = (fields: readonly string[], body: string) => {
      const block = ["[vibeterm_metadata]", ...fields, "[/vibeterm_metadata]"].join("\n")
      const text = `${block}\n\n---\n\n${body}`
      return { type: "text", text, metadata: { vibeterm: { schema: 1, provenance: { modelText: text, block, entries: [] } } } }
    }

    test("#given session.error reported the user's abort and the history does not show it yet #when the session goes idle #then no continuation is sent", async () => {
      // given
      const { hook, prompts } = goalHookWithReads(() => [USER_TURN, FINISHED_TURN])
      hook.setGoal("s1", "Ship it")
      await hook.event({ event: abort })

      // when
      await hook.event({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

      // then
      expect(prompts).toEqual([])
    })

    test.each([
      ["text", written],
      ["a prompt another session sent", delivered(["call: vibeterm_prompt_session", "from_session: ses_other", "delivery_id: dlv_1"], "Carry on")],
      ["only an image", { type: "file", mime: "image/png", url: "data:image/png;base64,AA==" }],
    ])(
      "#given an abort and then a message the user wrote with %s #when the session goes idle #then the continuation is sent",
      async (_name, part) => {
        // given
        const { hook, prompts } = goalHookWithReads(() => [USER_TURN, FINISHED_TURN])
        hook.setGoal("s1", "Ship it")
        await hook.event({ event: abort })
        for (const event of stored([part])) await hook.event({ event })

        // when
        await hook.event({ event: idle })

        // then
        expect(prompts).toEqual(["s1"])
      },
    )

    test.each([
      ["a message whose parts have not arrived", () => stored([])],
      ["a prompt OMO sent", () => stored([createInternalAgentContinuationTextPart("Continue working toward the goal")])],
      ["a compaction request", () => stored([{ type: "compaction", auto: true }])],
      ["a noReply note", () => stored([written], { noReply: true })],
      ["a finish notice", () => stored([delivered(["call: vibeterm_prompt_session", "reason: finished", "job_id: job_1", "session_id: ses_other"], "The session you asked to be told about finished.")])],
      ["a finish notice for two sessions", () => stored([delivered(["call: vibeterm_prompt_session", "reason: 2 watched sessions to report on", "job_ids: job_1, job_2"], "2 sessions you asked to be told about")])],
      ["several notices delivered as one", () => stored([delivered(["call: vibeterm_coalesced_notices", "coalesce_key: vibeterm-held-target", "batch_id: b_1", "notices: 2", "items:", "  - notice_id: n_1", "    wake: now"], "2 notices from vibeterm-held-target")])],
      ["a notice about a compaction", () => stored([delivered(["call: vibeterm_compact_session", "reason: failed", "job_id: job_1", "session_id: ses_other"], "The compaction failed.")])],
      ["a message stored before it", () => stored([written], { time: { created: 1 } })],
    ])(
      "#given an abort and then %s #when the session goes idle #then no continuation is sent",
      async (_name, events) => {
        // given
        const { hook, prompts } = goalHookWithReads(() => [USER_TURN, FINISHED_TURN])
        hook.setGoal("s1", "Ship it")
        await hook.event({ event: abort })
        for (const event of events()) await hook.event({ event })

        // when
        await hook.event({ event: idle })

        // then
        expect(prompts).toEqual([])
      },
    )

    test.each([
      ["an ESC at the terminal", { requester: "tui" }, []],
      ["a Stop through the API, which asks for the turn to end", { requester: "api", endsTurn: true }, []],
      ["an abort through the API, which a forced restart sends too", { requester: "api" }, ["s1"]],
    ])("#given %s and then a restart #when a turn has finished and the session goes idle #then only the user's stop still holds the goal, until the user writes", async (_name, sender, sent) => {
      // given
      const directory = mkdtempSync(join(tmpdir(), "goal-hook-"))
      const before = goalHookWithReads(() => [USER_TURN, FINISHED_TURN], { directory })
      before.hook.setGoal("s1", "Ship it")
      const error = { name: "MessageAbortedError", data: { message: "Aborted", cause: "cancel", ...sender } }
      await before.hook.event({ event: { type: "session.error", properties: { sessionID: "s1", error } } })
      const { hook, prompts } = goalHookWithReads(() => [USER_TURN, FINISHED_TURN], { directory })

      // when
      await hook.event({ event: idle })
      const afterRestart = [...prompts]
      for (const event of stored([written])) await hook.event({ event })
      if (afterRestart.length === 0) await hook.event({ event: idle })

      // then
      expect(afterRestart).toEqual(sent)
      expect(prompts).toEqual(["s1"])
      expect(hook.getGoal("s1")).not.toHaveProperty("stoppedAt")
    })

    test("#given an ESC, a restart and then a new goal #when the session goes idle #then the new goal waits as well, until the message of the user's own /goal", async () => {
      // given
      const directory = mkdtempSync(join(tmpdir(), "goal-hook-"))
      const before = goalHookWithReads(() => [USER_TURN, FINISHED_TURN], { directory })
      before.hook.setGoal("s1", "Ship it")
      const error = { name: "MessageAbortedError", data: { message: "Aborted", cause: "cancel", requester: "tui" } }
      await before.hook.event({ event: { type: "session.error", properties: { sessionID: "s1", error } } })
      const { hook, prompts } = goalHookWithReads(() => [USER_TURN, FINISHED_TURN], { directory })
      // The goal tools write through a controller of their own.
      createGoalController({ projectDir: directory }).setGoal("s1", "Ship the docs too")

      // when
      await hook.event({ event: idle })
      const afterAgent = [...prompts]
      hook.setGoal("s1", "Ship the user's own")
      for (const event of stored([{ type: "text", text: "<command-instruction>Set the goal</command-instruction>" }])) await hook.event({ event })
      await hook.event({ event: idle })

      // then
      expect(afterAgent).toEqual([])
      expect(prompts).toEqual(["s1"])
      expect(hook.getGoal("s1")).toMatchObject({ objective: "Ship the user's own" })
      expect(hook.getGoal("s1")).not.toHaveProperty("stoppedAt")
    })

    test("#given an abort in a session that is then paused and unpaused #when it goes idle #then the goal still waits for the user's message", async () => {
      // given
      let paused: unknown = { at: 1, mode: "soft", state: "paused", source: { kind: "tui" } }
      const { hook, prompts } = goalHookWithReads(() => [USER_TURN, FINISHED_TURN], {
        status: () => ({ type: "idle", paused }),
      })
      hook.setGoal("s1", "Ship it")
      await hook.event({ event: abort })
      await hook.event({ event: idle })

      // when
      paused = null
      await hook.event({ event: idle })
      const afterUnpause = [...prompts]
      for (const event of stored([written])) await hook.event({ event })
      await hook.event({ event: idle })

      // then
      expect(afterUnpause).toEqual([])
      expect(prompts).toEqual(["s1"])
    })
  })

  describe("an abort by OMO's own model fallback", () => {
    const abortedBy = (requester: string) => ({
      type: "session.error",
      properties: {
        sessionID: "s1",
        error: { name: "MessageAbortedError", data: { message: "Aborted", cause: "cancel", requester } },
      },
    })
    const idle = { type: "session.idle", properties: { sessionID: "s1" } }
    /** Each fallback as it switches the model of session s1; `abort` stands in for the engine's route. */
    const switchModel = {
      "the runtime fallback": (abort: () => Promise<unknown>) =>
        createAbortSessionRequest(
          unsafeTestValue({
            ctx: { client: { session: { abort } } },
            internallyAbortedSessions: new Set(),
            sessionLastAccess: new Map(),
          }),
        )("s1", "session.status.retry-signal"),
      "the model fallback": (abort: () => Promise<unknown>) =>
        createModelFallbackContinuationController({
          pluginConfig: unsafeTestValue({}),
          pluginContext: unsafeTestValue({
            directory: tmpdir(),
            client: { session: { abort, messages: async () => ({ data: [] }), promptAsync: async () => ({}) } },
          }),
          lastKnownModelBySession: new Map(),
          continuationsInFlight: new Set(),
          lastDispatchedContinuationKeys: new Map(),
        }).autoContinueAfterFallback("s1", "session.status"),
    }

    test.each(["the runtime fallback", "the model fallback"] as const)(
      "#given %s aborts the turn to switch the model #when the turn it sends again finishes and the session goes idle #then the goal goes on",
      async (fallback) => {
        // given
        const { hook, prompts } = goalHookWithReads(() => [USER_TURN, FINISHED_TURN])
        hook.setGoal("s1", "Ship it")
        await switchModel[fallback](() => hook.event({ event: abortedBy("api") }))
        releaseAllPromptAsyncReservationsForTesting()

        // when
        await hook.event({ event: idle })

        // then
        expect(prompts).toEqual(["s1"])
      },
    )

    test.each(["the runtime fallback", "the model fallback"] as const)(
      "#given an abort by %s that the engine reports only after half a minute #when the session goes idle #then the goal goes on",
      async (fallback) => {
        // given
        const realNow = Date.now
        const { hook, prompts } = goalHookWithReads(() => [USER_TURN, FINISHED_TURN])
        hook.setGoal("s1", "Ship it")
        try {
          await switchModel[fallback](async () => {
            Date.now = () => realNow() + 30_000
            await hook.event({ event: abortedBy("api") })
          })
          releaseAllPromptAsyncReservationsForTesting()

          // when
          await hook.event({ event: idle })
        } finally {
          Date.now = realNow
        }

        // then
        expect(prompts).toEqual(["s1"])
      },
    )

    test.each([
      ["fails", () => Promise.reject(new Error("socket hang up")), 60_000],
      ["never returns", () => new Promise<never>(() => {}), 180_000],
    ])("#given a fallback's abort call that %s #when the user stops a turn from elsewhere later #then the goal waits for the user", async (_name, abort, waitMs) => {
      // given
      const realNow = Date.now
      const { hook, prompts } = goalHookWithReads(() => [USER_TURN, FINISHED_TURN])
      hook.setGoal("s1", "Ship it")
      const switched = switchModel["the runtime fallback"](abort)
      if (waitMs === 60_000) await switched
      try {
        Date.now = () => realNow() + waitMs
        await hook.event({ event: abortedBy("api") })

        // when
        await hook.event({ event: idle })
      } finally {
        Date.now = realNow
      }

      // then
      expect(prompts).toEqual([])
    })

    test.each([
      ["the user presses ESC while the fallback aborts", [abortedBy("tui")], 0, []],
      ["the user stops the turn from elsewhere after that abort was reported", [abortedBy("api")], 0, [abortedBy("api")]],
      ["the user stops the turn a minute after an abort that was never reported", [], 60_000, [abortedBy("api")]],
    ])("#given %s #when the session goes idle #then the goal waits for the user", async (_name, during, waitMs, later) => {
      // given
      const realNow = Date.now
      const { hook, prompts } = goalHookWithReads(() => [USER_TURN, FINISHED_TURN])
      hook.setGoal("s1", "Ship it")
      try {
        await switchModel["the runtime fallback"](async () => {
          for (const event of during) await hook.event({ event })
        })
        Date.now = () => realNow() + waitMs
        for (const event of later) await hook.event({ event })

        // when
        await hook.event({ event: idle })
      } finally {
        Date.now = realNow
      }

      // then
      expect(prompts).toEqual([])
    })
  })

  describe("a history that cannot be read", () => {
    const idle = { type: "session.idle", properties: { sessionID: "s1" } }
    const unreadable = (failing: ReadonlySet<number>) => (read: number) => {
      if (failing.has(read)) throw new Error("database is locked")
      return [USER_TURN, FINISHED_TURN]
    }

    test("#given the gate's history read fails once #when the retry runs #then the continuation is sent", async () => {
      // given
      const { hook, prompts, retries } = goalHookWithReads(unreadable(new Set([0])))
      hook.setGoal("s1", "Ship it")
      await hook.event({ event: idle })

      // when
      expect(retries.map(({ delayMs }) => delayMs)).toEqual([1_000])
      await retries[0]?.run()

      // then
      expect(prompts).toEqual(["s1"])
    })

    test("#given the hook's own abort check fails once #when the retry runs #then the continuation is sent", async () => {
      // given
      const { hook, prompts, retries } = goalHookWithReads(unreadable(new Set([1])))
      hook.setGoal("s1", "Ship it")
      await hook.event({ event: idle })

      // when
      expect(prompts).toEqual([])
      await retries[0]?.run()

      // then
      expect(prompts).toEqual(["s1"])
    })

    test("#given every read fails #when each retry runs #then they are spaced 1, 5 and 15 s and then stop", async () => {
      // given
      const { hook, prompts, retries } = goalHookWithReads(() => {
        throw new Error("database is locked")
      })
      hook.setGoal("s1", "Ship it")
      await hook.event({ event: idle })

      // when
      for (let index = 0; index < retries.length; index++) await retries[index]?.run()

      // then
      expect(retries.map(({ delayMs }) => delayMs)).toEqual([1_000, 5_000, 15_000])
      expect(prompts).toEqual([])
    })

    test("#given a retry is waiting #when the plugin is disposed #then it is cancelled, and a later idle or the retry itself does nothing", async () => {
      // given
      const { hook, prompts, retries, reads, cancelledRetries } = goalHookWithReads(unreadable(new Set([0])))
      hook.setGoal("s1", "Ship it")
      await hook.event({ event: idle })
      const readsBefore = reads()

      // when
      disposeCreatedHooks({ goal: hook })
      const cancelled = cancelledRetries()
      await hook.event({ event: idle })
      await retries[0]?.run()

      // then
      expect(cancelled).toBe(1)
      expect(reads()).toBe(readsBefore)
      expect(retries).toHaveLength(1)
      expect(prompts).toEqual([])
    })

    test("#given the goal is paused before the retry runs #when it runs #then nothing is read or sent", async () => {
      // given
      const { hook, prompts, retries, reads } = goalHookWithReads(unreadable(new Set([0])))
      hook.setGoal("s1", "Ship it")
      await hook.event({ event: idle })
      hook.pauseGoal("s1")

      // when
      await retries[0]?.run()

      // then
      expect(reads()).toBe(1)
      expect(prompts).toEqual([])
    })

    test("#given the continuation failed after it was sent #when the gate reports it #then it is not retried", async () => {
      // given
      const { hook, prompts, retries } = goalHookWithReads(unreadable(new Set()), {
        send: async () => {
          throw new Error("socket hang up")
        },
      })
      hook.setGoal("s1", "Ship it")

      // when
      await hook.event({ event: idle })

      // then
      expect(prompts).toEqual(["s1"])
      expect(retries).toEqual([])
    })
  })

  describe("a last turn behind more notes than the first read holds", () => {
    const compacted = [
      { info: { id: "msg_c1", role: "user", time: { created: 4 } }, parts: [{ type: "compaction" }] },
      { info: { id: "msg_c2", role: "assistant", parentID: "msg_c1", summary: true, finish: "stop", time: { created: 5, completed: 6 } },
        parts: [{ type: "text", text: "Summary" }] },
    ]
    const [request, summary] = compacted
    const failedSummary = (error: object) => ({ ...summary, info: { ...summary?.info, id: "msg_c0", finish: undefined, error } })
    const escaped = failedSummary({ name: "MessageAbortedError", data: { message: "Aborted", cause: "cancel", requester: "tui" } })
    const lost = (cause: "dispose" | "killed") => failedSummary({ name: "MessageAbortedError", data: { message: "Aborted", cause } })
    const refused = failedSummary({ name: "APIError", data: { message: "Overloaded" } })
    const answered = { ...FINISHED_TURN, info: { ...FINISHED_TURN.info, id: "msg_a", time: { created: 7, completed: 8 } } }
    const notes = Array.from({ length: 20 }, (_, index) => ({
      info: { id: `msg_n${index}`, role: "user", noReply: true, time: { created: 10 + index } },
      parts: [{ type: "text", text: "A background task finished" }],
    }))

    test.each([
      ["the user stopped", [USER_TURN, ABORTED_TURN, ...notes], [], [20, 100]],
      ["finished", [USER_TURN, FINISHED_TURN, ...notes], ["s1"], [20, 100]],
      ["the user stopped before a compaction", [USER_TURN, ABORTED_TURN, ...compacted], [], [20]],
      ["the user stopped, with only a compaction's summary in the first read", [USER_TURN, ABORTED_TURN, ...compacted, ...notes.slice(2)], [], [20, 100]],
      ["finished after one the user stopped", [USER_TURN, ABORTED_TURN, ...compacted, answered], ["s1"], [20]],
      ["finished before a compaction the user cut off", [USER_TURN, FINISHED_TURN, request, escaped], [], [20]],
      ["finished after a compaction the user cut off", [USER_TURN, FINISHED_TURN, request, escaped, answered], ["s1"], [20]],
      ["finished before a compaction the user cut off and then repeated", [USER_TURN, FINISHED_TURN, request, escaped, ...compacted], [], [20]],
      ["finished before a compaction a restart cut off", [USER_TURN, FINISHED_TURN, request, lost("dispose")], [], [20]],
      ["finished before a compaction a restart cut off and that was then repeated", [USER_TURN, FINISHED_TURN, request, lost("dispose"), ...compacted], ["s1"], [20]],
      ["finished before a compaction a killed process cut off and that was then repeated", [USER_TURN, FINISHED_TURN, request, lost("killed"), ...compacted], ["s1"], [20]],
      ["finished before a compaction the user cut off, one a restart cut off and one that finished", [USER_TURN, FINISHED_TURN, request, escaped, request, lost("dispose"), ...compacted], [], [20]],
      ["finished before a compaction the provider refused", [USER_TURN, FINISHED_TURN, request, refused], ["s1"], [20]],
      ["finished with room to spare in the first read", [USER_TURN, FINISHED_TURN, ...notes.slice(2)], ["s1"], [20]],
    ])(
      "#given a last turn that %s #when the session goes idle #then it decides on that turn, never with an unlimited read",
      async (_name, history, sent, expectedLimits) => {
        // given
        const { hook, prompts, limits } = goalHookWithReads(() => history)
        hook.setGoal("s1", "Ship it")

        // when
        await hook.event({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

        // then
        expect(prompts).toEqual(sent)
        expect(limits).toEqual(expectedLimits)
      },
    )
  })

  test("#given the last turn finished #when the session goes idle with an active goal #then the continuation is sent", async () => {
    // given
    const prompts: string[] = []
    const ctx = {
      directory: mkdtempSync(join(tmpdir(), "goal-hook-")),
      client: {
        session: {
          messages: async () => ({
            data: [
              { info: { id: "msg_1", role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "Ship it" }] },
              {
                info: {
                  id: "msg_2",
                  role: "assistant",
                  parentID: "msg_1",
                  finish: "stop",
                  time: { created: 2, completed: 3 },
                },
                parts: [{ type: "text", text: "Done with step one" }],
              },
            ],
          }),
          promptAsync: async (input: { path: { id: string } }) => {
            prompts.push(input.path.id)
            return {}
          },
        },
      },
    } as unknown as PluginInput
    const hook = createGoalHook(ctx, { projectDir: ctx.directory })
    hook.setGoal("s1", "Ship it")

    // when
    await hook.event({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

    // then
    expect(prompts).toEqual(["s1"])
  })

  test("event without sessionID is ignored", async () => {
    const ctx = makePluginInput()
    const hook = createGoalHook(ctx, { projectDir: ctx.directory })
    hook.setGoal("s1", "Ship it")

    await hook.event({ event: { type: "session.idle", properties: {} } })

    expect(hook.getGoal("s1")?.status).toBe("active")
  })
})
