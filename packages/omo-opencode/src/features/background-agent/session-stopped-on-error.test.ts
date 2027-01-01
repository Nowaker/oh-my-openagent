/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { earlierMessages, endedEarly, getStoppedSessionError, idleProgress, messagesOfRun, readLastTurn } from "./session-stopped-on-error"

const RATE_LIMIT_ERROR = {
  name: "APIError",
  data: { message: "Rate limit reached for requests", statusCode: 429, isRetryable: true },
}

describe("getStoppedSessionError", () => {
  test("#given the latest message is an errored assistant turn #when read #then returns the error name and message", () => {
    // given
    const messages = [{ info: { role: "user" } }, { info: { role: "assistant", error: RATE_LIMIT_ERROR } }]

    // when
    const result = getStoppedSessionError(messages)

    // then
    expect(result).toBe("APIError: Rate limit reached for requests")
  })

  test("#given a recovery prompt after the errored turn #when read #then the session is not stopped", () => {
    // given
    const messages = [
      { info: { role: "user" } },
      { info: { role: "assistant", error: RATE_LIMIT_ERROR } },
      { info: { role: "user" } },
    ]

    // when
    const result = getStoppedSessionError(messages)

    // then
    expect(result).toBeUndefined()
  })

  test.each([
    ["an OpenCode notice", { type: "text", text: "Paused", ignored: true }],
    ["an OMO no-reply notice", { type: "text", text: "Noted\n<!-- OMO_INTERNAL_NOREPLY -->" }],
  ])("#given %s after the errored turn #when read #then the errored turn still decides", (_name, part) => {
    // given
    const messages = [
      { info: { role: "user" } },
      { info: { role: "assistant", error: RATE_LIMIT_ERROR } },
      { info: { role: "user" }, parts: [part] },
    ]

    // when
    const result = getStoppedSessionError(messages)

    // then
    expect(result).toBe("APIError: Rate limit reached for requests")
  })

  test("#given a prompt after the errored turn #when the last turn is read #then it is waiting and carries the errored turn behind it", () => {
    // given
    const messages = [
      { info: { role: "user" } },
      { info: { role: "assistant", error: RATE_LIMIT_ERROR } },
      { info: { role: "user" }, parts: [{ type: "text", text: "retry" }] },
      { info: { role: "user" }, parts: [{ type: "text", text: "and another" }] },
    ]

    // when
    const result = readLastTurn(messages)

    // then
    expect(result).toMatchObject({ kind: "waiting", behind: { kind: "errored", error: "APIError: Rate limit reached for requests" } })
  })

  test("#given a full answer whose closing compaction failed #when read #then the answer decides, not the failed summary", () => {
    // given
    const messages = [
      { info: { role: "user" } },
      { info: { role: "assistant", finish: "stop" } },
      { info: { role: "user" }, parts: [{ type: "compaction" }] },
      { info: { role: "assistant", summary: true, error: RATE_LIMIT_ERROR } },
    ]

    // when
    const result = getStoppedSessionError(messages)

    // then
    expect(result).toBeUndefined()
  })

  test("#given a step refused as too large, then a failed compaction #when read #then the refused step's error decides", () => {
    // given
    const messages = [
      { info: { role: "user" } },
      { info: { role: "assistant", error: RATE_LIMIT_ERROR } },
      { info: { role: "user" }, parts: [{ type: "compaction" }] },
      { info: { role: "assistant", summary: true, error: { name: "UnknownError", data: { message: "summary failed" } } } },
    ]

    // when
    const result = getStoppedSessionError(messages)

    // then
    expect(result).toBe("APIError: Rate limit reached for requests")
  })

  test("#given a note the engine stored as noReply after the errored turn #when read #then it is a notice and the error decides", () => {
    // given
    const messages = [
      { info: { role: "user" } },
      { info: { role: "assistant", error: RATE_LIMIT_ERROR } },
      { info: { role: "user", noReply: true }, parts: [{ type: "text", text: "FYI" }] },
    ]

    // when
    const result = getStoppedSessionError(messages)

    // then
    expect(result).toBe("APIError: Rate limit reached for requests")
  })

  test("#given prompts after the last turn #when read #then it is waiting on them, newest first", () => {
    // given
    const messages = [
      { info: { id: "msg_1", role: "assistant", time: { created: 1 } } },
      { info: { id: "msg_2", role: "user", time: { created: 2 } }, parts: [{ type: "text", text: "first" }] },
      { info: { id: "msg_3", role: "user", time: { created: 3 } }, parts: [{ type: "text", text: "second" }] },
      { info: { id: "msg_4", role: "user", noReply: true, time: { created: 4 } }, parts: [{ type: "text", text: "note" }] },
    ]

    // when
    const result = readLastTurn(messages)

    // then
    expect(result).toEqual({
      kind: "waiting",
      behind: { kind: "answered" },
      prompts: [
        { id: "msg_3", created: 3, text: "second" },
        { id: "msg_2", created: 2, text: "first" },
      ],
    })
  })

  test("#given an errored turn from before the current run #when read since the run started #then there is no turn yet", () => {
    // given
    const messages = [
      { info: { role: "user", time: { created: 1 } } },
      { info: { role: "assistant", error: RATE_LIMIT_ERROR, time: { created: 2 } } },
    ]

    // when
    const result = readLastTurn(messages, { since: 5 })

    // then
    expect(result).toBeUndefined()
  })

  test("#given the latest assistant turn has no error #when read #then the session is not stopped", () => {
    // given
    const messages = [{ info: { role: "user" } }, { info: { role: "assistant" } }]

    // when
    const result = getStoppedSessionError(messages)

    // then
    expect(result).toBeUndefined()
  })

  test("#given an error without a data message #when read #then falls back to the top-level fields", () => {
    // given
    const messages = [{ info: { role: "assistant", error: { name: "UnknownError", message: "socket hang up" } } }]

    // when
    const result = getStoppedSessionError(messages)

    // then
    expect(result).toBe("UnknownError: socket hang up")
  })

  test("#given no messages #when read #then the session is not stopped", () => {
    // given
    const messages: Array<{ info?: { role?: string; error?: unknown } }> = []

    // when
    const result = getStoppedSessionError(messages)

    // then
    expect(result).toBeUndefined()
  })
})

describe("which prompts a reply answers", () => {
  const prompt = (id: string, created: number) => ({ info: { id, role: "user", time: { created } }, parts: [{ type: "text", text: id }] })
  const reply = (id: string, parentID: string, created: number) => ({
    info: { id, role: "assistant", parentID, finish: "stop", time: { created, completed: created } },
    parts: [{ type: "text", text: `answer to ${parentID}` }],
  })
  const HOUR = 3_600_000

  test.each([
    ["a prompt dated after its own answer", [reply("msg_2", "msg_1", 10), prompt("msg_1", HOUR)], []],
    ["a prompt older than the one the reply names", [prompt("msg_1", 1), prompt("msg_2", 2), reply("msg_3", "msg_2", 3)], []],
    ["a prompt stored while the turn before it ran on", [prompt("msg_1", 1), prompt("msg_2", 2), reply("msg_3", "msg_1", 3)], ["msg_2"]],
    ["a prompt newer than the messages that hold the reply's own", [prompt("msg_2", 2), reply("msg_3", "msg_1", 3)], ["msg_2"]],
  ])("#given %s #when the last turn is read #then it waits only if no reply names it or a later one", (_name, messages, waiting) => {
    // when
    const turn = readLastTurn(messages)

    // then
    expect(turn?.kind === "waiting" ? turn.prompts.map(({ id }) => id) : []).toEqual(waiting)
    expect(turn?.kind).toBe(waiting.length > 0 ? "waiting" : "answered")
  })

  test("#given a waiting prompt that is a run of its own #when the last turn is read #then it holds nothing back", () => {
    const messages = [prompt("msg_1", 1), prompt("msg_2", 2), reply("msg_3", "msg_1", 3)]

    expect(readLastTurn(messages, { apart: new Set(["msg_2"]) })?.kind).toBe("answered")
  })

  test.each([
    ["all of the session was read, and it is dated ahead", true,
      [prompt("msg_3", 1), reply("msg_4", "msg_3", 2), prompt("msg_1", HOUR), reply("msg_2", "msg_1", HOUR + 1)], ["msg_3", "msg_4"]],
    ["only the newest messages were read, and older ones show up later", false,
      [prompt("msg_0", 1), prompt("msg_1", 2), reply("msg_2", "msg_1", 3), prompt("msg_3", 4)], ["msg_3"]],
    ["a late reply to the earlier prompt comes in", true,
      [prompt("msg_1", 1), reply("msg_2", "msg_1", 2), prompt("msg_3", 3), reply("msg_4", "msg_1", 4)], ["msg_3"]],
  ])("#given what a session held before a run, when %s #when the run's messages are picked #then none of the earlier run's are among them", (_name, complete, messages, own) => {
    // given
    const earlier = earlierMessages([prompt("msg_1", 1), reply("msg_2", "msg_1", 2)], complete)

    // when, then
    expect(messagesOfRun(messages, earlier).map(({ info }) => info.id)).toEqual(own)
  })
})

describe("a last step that ended with stop", () => {
  test.each([
    ["a tool call that ran", { type: "tool", state: { status: "completed" } }, "unfinished"],
    ["a tool call still running", { type: "tool", state: { status: "running" } }, "unfinished"],
    ["a call the provider ran itself", { type: "tool", metadata: { providerExecuted: true }, state: { status: "completed" } }, "answered"],
    ["a call an abort left behind", { type: "tool", state: { status: "error", metadata: { interrupted: true } } }, "answered"],
  ] as const)("#given it made %s #when the last turn is read #then the engine's rule decides whether it goes on", (_name, part, kind) => {
    // given
    const messages = [
      { info: { id: "msg_1", role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "work" }] },
      { info: { id: "msg_2", role: "assistant", finish: "stop", time: { created: 2, completed: 3 } }, parts: [{ type: "text", text: "Looking" }, part] },
    ]

    // when, then
    expect(readLastTurn(messages)?.kind).toBe(kind)
  })
})

describe("endedEarly", () => {
  const aborted = (data: Record<string, unknown>) => ({ error: { name: "MessageAbortedError", data: { message: "Aborted", ...data } } })

  test.each([
    ["an ESC in the middle of the step", aborted({ cause: "cancel", requester: "tui" }), "cancel"],
    ["a revert in the middle of the step", aborted({ cause: "cancel", requester: "tui-revert" }), "cancel"],
    ["a cancel through the API, which a restart sends too", aborted({ cause: "cancel", requester: "api" }), undefined],
    ["a cancel through the API that asks for the turn to end", aborted({ cause: "cancel", requester: "api", endsTurn: true }), "cancel"],
    ["a cancel that asks for the turn to end and names no sender", aborted({ cause: "cancel", endsTurn: true }), "cancel"],
    ["a cancel through the API that says the turn goes on", aborted({ cause: "cancel", requester: "api", endsTurn: false }), undefined],
    ["a cancel through the API with a text in place of the flag", aborted({ cause: "cancel", requester: "api", endsTurn: "true" }), undefined],
    ["an ESC in the middle of the step, from an engine that stores both", aborted({ cause: "cancel", requester: "tui", endsTurn: true }), "cancel"],
    ["another error that carries the flag", { error: { name: "APIError", data: { message: "Overloaded", endsTurn: true } } }, undefined],
    ["an engine that shut down", aborted({ cause: "dispose", dispose: "exit" }), undefined],
    ["an abort of an engine that stores no sender", aborted({}), undefined],
    ["a rejected permission", { ended: "reject" }, "reject"],
    ["a cancel between two steps", { ended: "cancel" }, "cancel"],
  ] as const)("#given %s #when the step is read #then only a person's end counts", (_name, info, expected) => {
    expect(endedEarly(info)).toBe(expected)
  })
})

describe("idleProgress", () => {
  const prompt = (id: string, created: number, noReply = false) => ({
    info: { id, role: "user", time: { created }, ...(noReply && { noReply }) },
    parts: [{ type: "text", text: id }],
  })
  const answer = {
    info: { id: "msg_2", role: "assistant", parentID: "msg_1", finish: "stop", time: { created: 2, completed: 3 } },
    parts: [{ type: "text", text: "done" }],
  }

  test("#given a prompt after an answer #when read #then the turn is unfinished, and a further prompt changes the mark", () => {
    // when
    const waiting = idleProgress([prompt("msg_1", 1), answer, prompt("msg_4", 4)])
    const another = idleProgress([prompt("msg_1", 1), answer, prompt("msg_4", 4), prompt("msg_5", 5)])

    // then
    expect(waiting.unfinished).toBe(true)
    expect(another.unfinished).toBe(true)
    expect(another.mark).not.toBe(waiting.mark)
  })

  test("#given only a notice after an answer #when read #then the turn is over", () => {
    expect(idleProgress([prompt("msg_1", 1), answer, prompt("msg_4", 4, true)]).unfinished).toBe(false)
  })
})
