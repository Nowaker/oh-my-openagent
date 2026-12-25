import { describe, expect, test } from "bun:test"
import type { SessionMessage } from "./executor-types"
import { getTerminalSessionError, isSessionComplete } from "./sync-session-turns"

const SUMMARY_REJECTED = { name: "UnknownError", data: { message: "summary rejected" } }

/** A user prompt, then the assistant step before the compaction, then a compaction whose summary failed. */
function failedCompactionAfter(step: SessionMessage["info"]): SessionMessage[] {
  return [
    { info: { id: "msg_1", role: "user" }, parts: [{ type: "text", text: "work" }] },
    { info: { id: "msg_2", role: "assistant", ...step }, parts: [{ type: "text", text: "Full answer" }] },
    { info: { id: "msg_3", role: "user" }, parts: [{ type: "compaction" }] },
    { info: { id: "msg_4", role: "assistant", summary: true, error: SUMMARY_REJECTED }, parts: [] },
  ]
}

describe("a foreground child's last turn", () => {
  test("#given a full answer whose closing compaction failed #when the turns are read #then the child is complete, without an error", () => {
    // given
    const messages = failedCompactionAfter({ finish: "stop" })

    // when, then
    expect(getTerminalSessionError(messages)).toBeNull()
    expect(isSessionComplete(messages)).toBe(true)
  })

  test("#given a step refused as too large, then a failed compaction #when the turns are read #then the refused step's error is reported", () => {
    // given
    const messages = failedCompactionAfter({ error: { data: { message: "Input exceeds the context window" } } })

    // when, then
    expect(getTerminalSessionError(messages)).toBe("Input exceeds the context window")
    expect(isSessionComplete(messages)).toBe(false)
  })

  test.each([
    ["a prompt no reply names yet", {}, false],
    ["a turnless note", { noReply: true }, true],
  ])("#given %s stored before the last answer to an earlier prompt #when the turns are read #then complete is %s", (_name, mark, complete) => {
    // given
    const messages: SessionMessage[] = [
      { info: { id: "msg_1", role: "user" }, parts: [{ type: "text", text: "work" }] },
      { info: { id: "msg_2", role: "user", ...mark }, parts: [{ type: "text", text: "more" }] },
      { info: { id: "msg_3", role: "assistant", parentID: "msg_1", finish: "stop" }, parts: [{ type: "text", text: "Full answer" }] },
    ]

    // when, then
    expect(isSessionComplete(messages)).toBe(complete)
  })

  test.each([["reject", true], ["cancel", true], [undefined, false]])("#given a last tool-calls step stored with ended %s #when the turns are read #then complete is %s", (ended, complete) => {
    // given
    const messages: SessionMessage[] = [
      { info: { id: "msg_1", role: "user" }, parts: [{ type: "text", text: "work" }] },
      { info: { id: "msg_2", role: "assistant", finish: "tool-calls", ended }, parts: [{ type: "tool" }] },
    ]

    // when, then
    expect(isSessionComplete(messages)).toBe(complete)
  })

  test.each([
    ["tui", true, null],
    ["api", false, "Aborted"],
  ])("#given a step cut off by a cancel from %s #when the turns are read #then complete is %s, with the error %s", (requester, complete, error) => {
    // given
    const aborted = { name: "MessageAbortedError", data: { message: "Aborted", cause: "cancel", requester } }
    const messages: SessionMessage[] = [
      { info: { id: "msg_1", role: "user" }, parts: [{ type: "text", text: "work" }] },
      { info: { id: "msg_2", role: "assistant", error: aborted }, parts: [{ type: "text", text: "Partial words" }] },
    ]

    // when, then
    expect(isSessionComplete(messages)).toBe(complete)
    expect(getTerminalSessionError(messages)).toBe(error)
  })

  test("#given a stop step whose only tool call the provider ran itself #when the turns are read #then the child is complete", () => {
    // given
    const search = { type: "tool", metadata: { providerExecuted: true }, state: { status: "completed" } }
    const messages: SessionMessage[] = [
      { info: { id: "msg_1", role: "user" }, parts: [{ type: "text", text: "work" }] },
      { info: { id: "msg_2", role: "assistant", finish: "stop" }, parts: [search, { type: "text", text: "Full answer" }] },
    ]

    // when, then
    expect(isSessionComplete(messages)).toBe(true)
  })
})
