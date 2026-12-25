import { describe, expect, mock, test } from "bun:test"

import { earlierMessages, UNFINISHED_STEP_IDLE_MS } from "../../features/background-agent/session-stopped-on-error"
import { waitForCompletion } from "./completion-poller"

function createToolContext(): Parameters<typeof waitForCompletion>[1] {
  return {
    sessionID: "parent-session",
    messageID: "parent-message",
    agent: "sisyphus",
    abort: new AbortController().signal,
    metadata: mock(() => {}),
  }
}

function createContext(args: {
  status: ReturnType<typeof mock>
  messages: ReturnType<typeof mock>
}): Parameters<typeof waitForCompletion>[2] {
  return {
    client: {
      session: {
        status: args.status,
        messages: args.messages,
      },
    },
  } as never
}

const PAUSE = { at: 1, state: "paused", mode: "soft", source: { kind: "tui" } }
/** A recovery pause that nothing ends. */
const FINAL_PAUSE = { at: 1, state: "paused", mode: "soft", source: { kind: "api", client: "parked-child-recovery" }, recovery: "outcome-unknown" }
const USER = { info: { id: "msg_1", role: "user", time: { created: 10 } }, parts: [{ type: "text", text: "Review the diff" }] }
const TOOL_STEP = {
  info: { id: "msg_2", role: "assistant", parentID: "msg_1", finish: "tool-calls", time: { created: 20, completed: 30 } },
  parts: [{ type: "text", text: "Reading the first file" }],
}

const ANSWER = {
  info: { id: "msg_2", role: "assistant", parentID: "msg_1", finish: "stop", time: { created: 20, completed: 30 } },
  parts: [{ type: "text", text: "The first answer" }],
}
const NEXT_PROMPT = { info: { id: "msg_3", role: "user", time: { created: 40 } }, parts: [{ type: "text", text: "And the tests?" }] }

/** A child paused after a tool step, then running its next step, then done: by poll number, starting at 1. */
function pausedThenDone(poll: number) {
  const history: unknown[] = [USER, TOOL_STEP]
  if (poll === 5) history.push({ info: { id: "msg_3", role: "assistant", parentID: "msg_1", time: { created: 40 } }, parts: [] })
  if (poll >= 6) {
    history.push({
      info: { id: "msg_3", role: "assistant", parentID: "msg_1", finish: "stop", time: { created: 40, completed: 50 } },
      parts: [{ type: "text", text: "The diff looks right" }],
    })
  }
  return { status: poll <= 4 ? { type: "idle", paused: PAUSE } : { type: "idle" }, history }
}

/** Runs `run` with a clock that moves `stepMs` on every read and timers that fire at once; returns the clock. */
async function withFakeClock<T>(stepMs: number, run: (now: () => number) => Promise<T>): Promise<T> {
  const originalDateNow = Date.now
  const originalSetTimeout = globalThis.setTimeout
  let currentTime = 0
  Date.now = () => {
    currentTime += stepMs
    return currentTime
  }
  globalThis.setTimeout = ((handler: TimerHandler) => {
    if (typeof handler === "function") {
      handler()
    }
    return originalSetTimeout(() => {}, 0)
  }) as typeof globalThis.setTimeout
  try {
    return await run(() => currentTime)
  } finally {
    Date.now = originalDateNow
    globalThis.setTimeout = originalSetTimeout
  }
}

describe("waitForCompletion", () => {
  test("#given a child paused after a tool step, then running its next step #when it is polled #then it is done only after its answer stays the same, read with a limit", async () => {
    // given
    let polls = 0
    const limits: unknown[] = []
    const status = mock(async () => {
      polls++
      return { data: { "ses-paused": pausedThenDone(polls).status } }
    })
    const messages = mock(async (request?: { query?: { limit?: unknown } }) => {
      limits.push(request?.query?.limit)
      return { data: pausedThenDone(polls).history }
    })

    // when
    const result = await withFakeClock(100, () =>
      waitForCompletion("ses-paused", createToolContext(), createContext({ status, messages })),
    )

    // then
    expect(result).toBe("completed")
    expect(polls).toBe(9)
    expect(limits).toHaveLength(5)
    expect(limits.every((limit) => typeof limit === "number" && limit > 0)).toBe(true)
  })

  test("#given a child paused for longer than the wait limit #when it is unpaused and answers #then the wait still completes", async () => {
    // given
    let polls = 0
    const status = mock(async () => ({ data: { "ses-long-pause": ++polls <= 40 ? { type: "idle", paused: PAUSE } : { type: "idle" } } }))
    const messages = mock(async () => ({ data: [USER, ANSWER] }))

    // when
    const result = await withFakeClock(10_000, () =>
      waitForCompletion("ses-long-pause", createToolContext(), createContext({ status, messages })),
    )

    // then
    expect(result).toBe("completed")
    expect(polls).toBe(44)
  })

  test.each([
    ["a person paused it just as the time ran out", PAUSE, 200_000],
    ["it is in a pause nothing ends", FINAL_PAUSE, 10_000],
  ])("#given a child whose wait times out when %s #then the child is handed to the background, which reports the pause", async (_name, paused, stepMs) => {
    // given
    const status = { type: "idle", paused }
    const context = createContext({
      status: mock(async () => ({ data: { "ses-paused-timeout": status } })),
      messages: mock(async () => ({ data: [USER, TOOL_STEP] })),
    })

    // when
    const result = await withFakeClock(stepMs, () => waitForCompletion("ses-paused-timeout", createToolContext(), context))

    // then
    expect(result).toBe("handed-off")
  })

  test("#given a child unpaused with an unanswered prompt after an earlier answer #when it is polled #then it is not done until that prompt is answered", async () => {
    // given
    let polls = 0
    const status = mock(async () => {
      polls++
      return { data: { "ses-waiting": { type: "idle" } } }
    })
    const messages = mock(async () => ({
      data: polls <= 5
        ? [USER, ANSWER, NEXT_PROMPT]
        : [USER, ANSWER, NEXT_PROMPT, {
            info: { id: "msg_4", role: "assistant", parentID: "msg_3", finish: "stop", time: { created: 50, completed: 60 } },
            parts: [{ type: "text", text: "The tests pass" }],
          }],
    }))

    // when
    const result = await withFakeClock(100, () =>
      waitForCompletion("ses-waiting", createToolContext(), createContext({ status, messages })),
    )

    // then
    expect(result).toBe("completed")
    expect(polls).toBe(9)
  })

  test("#given a child used again that still holds only its old answer #when it is polled #then it is not done until this call's prompt is answered", async () => {
    // given
    let polls = 0
    const status = mock(async () => {
      polls++
      return { data: { "ses-reused": { type: "idle" } } }
    })
    const messages = mock(async () => ({
      data: polls <= 5 ? [USER, ANSWER] : [USER, ANSWER, NEXT_PROMPT, {
        info: { id: "msg_4", role: "assistant", parentID: "msg_3", finish: "stop", time: { created: 50, completed: 60 } },
        parts: [{ type: "text", text: "The tests pass" }],
      }],
    }))

    // when
    const result = await withFakeClock(100, () =>
      waitForCompletion("ses-reused", createToolContext(), createContext({ status, messages }), undefined, undefined, undefined,
        earlierMessages([USER, ANSWER], true)),
    )

    // then
    expect(result).toBe("completed")
    expect(polls).toBe(9)
  })

  test.each([
    ["a tool-calls step, with the default limit", [USER, TOOL_STEP], undefined],
    ["a tool-calls step, with a limit of 0", [USER, TOOL_STEP], 0],
    ["an unanswered prompt", [USER, ANSWER, NEXT_PROMPT], undefined],
  ] as const)("#given a child that stays idle on %s #when it is polled #then the wait ends as stopped mid-turn once that state has stayed the same for the bound, not before", async (_name, history, timeoutMs) => {
    // given
    const reads: number[] = []
    let now = () => 0
    const status = mock(async () => ({ data: { "ses-stopped": { type: "idle" } } }))
    const messages = mock(async () => {
      reads.push(now())
      return { data: history }
    })

    // when
    const result = await withFakeClock(1_000, (clock) => {
      now = clock
      return waitForCompletion("ses-stopped", createToolContext(), createContext({ status, messages }), timeoutMs)
    })

    // then
    expect(result).toBe("stopped-mid-turn")
    const waited = (reads.at(-1) ?? 0) - (reads[0] ?? 0)
    expect(waited).toBeGreaterThanOrEqual(UNFINISHED_STEP_IDLE_MS)
    expect(waited).toBeLessThan(UNFINISHED_STEP_IDLE_MS + 10_000)
  })

  test("#given a wait limit no longer than the bound #when the child stays idle on a tool-calls step until it runs out #then the child goes on in the background", async () => {
    // given
    const context = createContext({
      status: mock(async () => ({ data: { "ses-short-limit": { type: "idle" } } })),
      messages: mock(async () => ({ data: [USER, TOOL_STEP] })),
    })

    // when
    const result = await withFakeClock(1_000, () =>
      waitForCompletion("ses-short-limit", createToolContext(), context, UNFINISHED_STEP_IDLE_MS),
    )

    // then
    expect(result).toBe("handed-off")
  })

  test("#given a wait limit #when it runs out just as the child has finished #then its answer is the result", async () => {
    // given
    const context = createContext({
      status: mock(async () => ({ data: { "ses-just-done": { type: "idle" } } })),
      messages: mock(async () => ({ data: [USER, ANSWER] })),
    })

    // when
    const result = await withFakeClock(1_000, () => waitForCompletion("ses-just-done", createToolContext(), context, 2_500))

    // then
    expect(result).toBe("completed")
    expect(context.client.session.messages).toHaveBeenCalledTimes(1)
  })

  test.each(["reject", "cancel"])("#given a person ended the child's turn at a tool-calls step (%s) #when it is polled #then the wait ends as stopped mid-turn without the bound", async (ended) => {
    // given
    let polls = 0
    const status = mock(async () => {
      polls++
      return { data: { "ses-ended": { type: "idle" } } }
    })
    const messages = mock(async () => ({ data: [USER, { ...TOOL_STEP, info: { ...TOOL_STEP.info, ended } }] }))

    // when
    const result = await withFakeClock(100, () =>
      waitForCompletion("ses-ended", createToolContext(), createContext({ status, messages })),
    )

    // then
    expect(result).toBe("stopped-mid-turn")
    expect(polls).toBe(4)
  })

  test("#given promptAsync returned before OpenCode saved a user message #when the child session stays idle with zero messages #then it fails as a prompt acceptance error", async () => {
    // given
    const originalDateNow = Date.now
    const originalSetTimeout = globalThis.setTimeout
    let currentTime = 0
    Date.now = () => {
      currentTime += 60_000
      return currentTime
    }
    globalThis.setTimeout = ((handler: TimerHandler) => {
      if (typeof handler === "function") {
        handler()
      }
      return originalSetTimeout(() => {}, 0)
    }) as typeof globalThis.setTimeout

    const status = mock(async () => ({ data: { "ses-undurable": { type: "idle" } } }))
    const messages = mock(async () => ({ data: [] }))

    try {
      // when
      const result = waitForCompletion("ses-undurable", createToolContext(), createContext({ status, messages }))

      // then
      await expect(result).rejects.toThrow("Prompt was not durably accepted by OpenCode")
      expect(messages).toHaveBeenCalled()
    } finally {
      Date.now = originalDateNow
      globalThis.setTimeout = originalSetTimeout
    }
  })

  test("#given the child session has durable messages #when it stays idle and stable #then completion succeeds", async () => {
    // given
    const originalDateNow = Date.now
    const originalSetTimeout = globalThis.setTimeout
    let currentTime = 0
    Date.now = () => {
      currentTime += 100
      return currentTime
    }
    globalThis.setTimeout = ((handler: TimerHandler) => {
      if (typeof handler === "function") {
        handler()
      }
      return originalSetTimeout(() => {}, 0)
    }) as typeof globalThis.setTimeout

    const status = mock(async () => ({ data: { "ses-complete": { type: "idle" } } }))
    const messages = mock(async () => ({
      data: [{ info: { id: "msg-user", role: "user" } }, { info: { id: "msg-assistant", role: "assistant" } }],
    }))

    try {
      // when
      await waitForCompletion("ses-complete", createToolContext(), createContext({ status, messages }))

      // then
      expect(messages).toHaveBeenCalled()
    } finally {
      Date.now = originalDateNow
      globalThis.setTimeout = originalSetTimeout
    }
  })

  describe("#given a child that stays busy for an hour of clock time before it settles", () => {
    function runHourLongChild(timeoutMs: number | undefined) {
      const originalDateNow = Date.now
      const originalSetTimeout = globalThis.setTimeout
      let currentTime = 0
      Date.now = () => {
        currentTime += 10 * 60_000
        return currentTime
      }
      globalThis.setTimeout = ((handler: TimerHandler) => {
        if (typeof handler === "function") handler()
        return originalSetTimeout(() => {}, 0)
      }) as typeof globalThis.setTimeout
      let statusCalls = 0
      const status = mock(async () => {
        statusCalls += 1
        return { data: { "ses-hour": { type: statusCalls <= 6 ? "busy" : "idle" } } }
      })
      const messages = mock(async () => ({
        data: [{ info: { id: "msg-user", role: "user" } }, { info: { id: "msg-assistant", role: "assistant" } }],
      }))
      const restore = () => {
        Date.now = originalDateNow
        globalThis.setTimeout = originalSetTimeout
      }
      return {
        run: waitForCompletion("ses-hour", createToolContext(), createContext({ status, messages }), timeoutMs),
        restore,
      }
    }

    test("#when no limit is configured #then the 5 minute default ends the wait", async () => {
      // given
      const { run, restore } = runHourLongChild(undefined)
      try {
        // then
        await expect(run).resolves.toBe("handed-off")
      } finally {
        restore()
      }
    })

    test("#when the limit is 0 #then the wait never times out", async () => {
      // given
      const { run, restore } = runHourLongChild(0)
      try {
        // then
        await expect(run).resolves.toBe("completed")
      } finally {
        restore()
      }
    })
  })

  test("#given the handoff signal has fired #when waiting #then it returns handed-off and leaves the child alone", async () => {
    // given
    const status = mock(async () => ({ data: { "ses-busy": { type: "busy" } } }))
    const messages = mock(async () => ({ data: [] }))
    const controller = new AbortController()
    controller.abort()

    // when
    const result = await waitForCompletion(
      "ses-busy",
      createToolContext(),
      createContext({ status, messages }),
      60_000,
      controller.signal,
    )

    // then
    expect(result).toBe("handed-off")
    expect(status).not.toHaveBeenCalled()
  })
})
