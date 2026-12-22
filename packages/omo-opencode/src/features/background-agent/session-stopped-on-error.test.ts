/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { getStoppedSessionError, readLastTurn } from "./session-stopped-on-error"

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
    expect(result).toEqual({ kind: "waiting", behind: { kind: "errored", error: "APIError: Rate limit reached for requests" } })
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
