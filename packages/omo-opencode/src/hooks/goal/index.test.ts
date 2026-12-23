import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PluginInput } from "@opencode-ai/plugin"
import { releaseAllPromptAsyncReservationsForTesting } from "../shared/prompt-async-gate"
import { createGoalHook, type GoalHook } from "./index"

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

const FINISHED_TURN = {
  info: { id: "msg_2", role: "assistant", parentID: "msg_1", finish: "stop", time: { created: 2, completed: 3 } },
  parts: [{ type: "text", text: "Done with step one" }],
}

/** Lets the fake clock run for `ms`, with the promises that wait on its timers. */
async function pass(ms: number): Promise<void> {
  for (let passed = 0; passed < ms; passed += 50) {
    jest.advanceTimersByTime(50)
    for (let index = 0; index < 25; index++) await Promise.resolve()
  }
}

/** Awaits work that waits for the gate's 150 ms settle on the fake clock. */
async function settle(work: Promise<void>): Promise<void> {
  await pass(200)
  await work
}

/** A goal hook whose history reads return `historyAt(n)` for the n-th read; records each continuation sent. */
function goalHookWithReads(historyAt: (read: number) => unknown[]) {
  const prompts: string[] = []
  let reads = 0
  const ctx = {
    directory: mkdtempSync(join(tmpdir(), "goal-hook-")),
    client: {
      session: {
        messages: async () => ({ data: historyAt(reads++) }),
        promptAsync: async (input: { path: { id: string } }) => {
          prompts.push(input.path.id)
          return {}
        },
      },
    },
  } as unknown as PluginInput
  const hook = createGoalHook(ctx, { projectDir: ctx.directory })
  return { hook, prompts, reads: () => reads }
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

  test.each([
    { change: "cleared", apply: (hook: GoalHook) => void hook.clearGoal("s1") },
    { change: "replaced", apply: (hook: GoalHook) => void hook.setGoal("s1", "Something else") },
    { change: "paused", apply: (hook: GoalHook) => void hook.pauseGoal("s1") },
    { change: "completed", apply: (hook: GoalHook) => void hook.markComplete("s1") },
  ])(
    "#given a goal $change while its continuation is being checked #when the check ends #then nothing is sent",
    async ({ apply }) => {
      // given
      let hook: GoalHook | undefined
      const goal = goalHookWithReads(() => {
        if (hook) apply(hook)
        return [USER_TURN, FINISHED_TURN]
      })
      hook = goal.hook
      hook.setGoal("s1", "Ship it")

      // when
      await hook.event({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

      // then
      expect(goal.prompts).toEqual([])
    },
  )

  describe("a turn that ends soon after its goal prompt", () => {
    const REPEAT_WINDOW_MS = 5_000
    const idle = { event: { type: "session.idle", properties: { sessionID: "s1" } } }
    const turn = (n: number) => [
      { info: { id: `msg_${n}_user`, role: "user", time: { created: n } }, parts: [{ type: "text", text: "go" }] },
      { ...FINISHED_TURN, info: { ...FINISHED_TURN.info, id: `msg_${n}_answer`, parentID: `msg_${n}_user` } },
    ]

    beforeEach(() => {
      jest.useFakeTimers()
    })

    afterEach(() => {
      jest.useRealTimers()
      releaseAllPromptAsyncReservationsForTesting()
    })

    /** Sends the first goal prompt; the history then holds as many finished turns as `turns()` says. */
    async function afterFirstPrompt(turns: () => number) {
      const goal = goalHookWithReads(() => Array.from({ length: turns() }, (_, index) => turn(index + 1)).flat())
      goal.hook.setGoal("s1", "Ship it")
      await settle(goal.hook.event(idle))
      expect(goal.prompts).toEqual(["s1"])
      return goal
    }

    test.each([1_000, 3_000])(
      "gets its next prompt once the repeat window is over (ended after %d ms)",
      async (endsAfter) => {
        // given
        let turns = 1
        const { hook, prompts } = await afterFirstPrompt(() => turns)

        // when - the prompt's turn ends inside the window
        await pass(endsAfter)
        turns = 2
        await settle(hook.event(idle))

        // then
        expect(prompts).toHaveLength(1)
        await pass(REPEAT_WINDOW_MS + 200)
        expect(prompts).toHaveLength(2)
        await pass(4 * REPEAT_WINDOW_MS)
        expect(prompts).toHaveLength(2)
      },
    )

    test("is not prompted twice when a second idle event reports the turn before it", async () => {
      // given
      const { hook, prompts } = await afterFirstPrompt(() => 1)

      // when - the prompt itself has no answer yet
      await settle(hook.event(idle))
      await pass(4 * REPEAT_WINDOW_MS)

      // then
      expect(prompts).toHaveLength(1)
    })

    test("gets no later prompt when the goal is cleared or the session deleted meanwhile", async () => {
      for (const end of ["clear", "delete"] as const) {
        // given
        let turns = 1
        const { hook, prompts } = await afterFirstPrompt(() => turns)
        turns = 2
        await settle(hook.event(idle))

        // when
        if (end === "clear") hook.clearGoal("s1")
        else await hook.event({ event: { type: "session.deleted", properties: { sessionID: "s1" } } })
        await pass(4 * REPEAT_WINDOW_MS)

        // then
        expect(prompts).toHaveLength(1)
        releaseAllPromptAsyncReservationsForTesting()
      }
    })
  })

  test("event without sessionID is ignored", async () => {
    const ctx = makePluginInput()
    const hook = createGoalHook(ctx, { projectDir: ctx.directory })
    hook.setGoal("s1", "Ship it")

    await hook.event({ event: { type: "session.idle", properties: {} } })

    expect(hook.getGoal("s1")?.status).toBe("active")
  })
})
