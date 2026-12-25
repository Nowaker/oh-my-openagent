/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import type { PluginInput } from "@opencode-ai/plugin"
import { endedEarlyNote } from "../../features/background-agent/session-stopped-on-error"
import { processMessages, readSyncReply } from "./message-processor"

const ENGINE_TEXT =
  "The model's route refused this subagent's resubmitted input without proof that it had not run, so the step may already have run. It was not sent again. Relaunch the subagent."

function turn(sessionID: string, error: unknown) {
  return {
    info: { id: `msg_${sessionID}_2`, role: "assistant" as const, sessionID, error, time: { created: 2 } },
    parts: [{ type: "text", text: "Partial words" }],
  }
}

function context(messages: unknown[]): PluginInput {
  return { client: { session: { messages: async () => ({ data: messages }) } } } as unknown as PluginInput
}

describe("call_omo_agent reading a child's answer", () => {
  test("#given the child's last turn ended on an error #when its messages are read #then the error is returned, not its partial text", async () => {
    // given
    const sessionID = "ses_errored_history"
    const messages = [
      { info: { id: `msg_${sessionID}_1`, role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "work" }] },
      turn(sessionID, { name: "UnknownError", data: { message: ENGINE_TEXT } }),
    ]

    // when
    const result = await processMessages(sessionID, context(messages))

    // then
    expect(result).toStartWith("Error:")
    expect(result).toContain(ENGINE_TEXT)
    expect(result).not.toContain("Partial words")
  })

  test("#given a person pressed ESC in the middle of the child's step #when its messages are read #then its text comes with a note that says so", async () => {
    // given
    const sessionID = "ses_escaped"
    const escaped = turn(sessionID, { name: "MessageAbortedError", data: { message: "Aborted", cause: "cancel", requester: "tui" } })

    // when
    const result = await processMessages(sessionID, context([escaped]))

    // then
    expect(result).toContain(endedEarlyNote("cancel"))
    expect(result).toContain("Partial words")
  })

  test("#given a notice after the errored turn #when its messages are read #then the error is still returned", async () => {
    // given
    const sessionID = "ses_errored_then_notice"
    const messages = [
      { info: { id: `msg_${sessionID}_1`, role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "work" }] },
      turn(sessionID, { name: "UnknownError", data: { message: ENGINE_TEXT } }),
      { info: { id: `msg_${sessionID}_3`, role: "user", time: { created: 3 } }, parts: [{ type: "text", text: "Paused", ignored: true }] },
    ]

    // when
    const result = await processMessages(sessionID, context(messages))

    // then
    expect(result).toContain(ENGINE_TEXT)
    expect(result).not.toContain("Partial words")
  })

  test("#given a full answer whose closing compaction failed #when its messages are read #then the answer is returned", async () => {
    // given
    const sessionID = "ses_compaction_failed"
    const messages = [
      { info: { id: `msg_${sessionID}_1`, role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "work" }] },
      { info: { id: `msg_${sessionID}_2`, role: "assistant", sessionID, finish: "stop", time: { created: 2 } }, parts: [{ type: "text", text: "Full answer" }] },
      { info: { id: `msg_${sessionID}_3`, role: "user", time: { created: 3 } }, parts: [{ type: "compaction" }] },
      { info: { id: `msg_${sessionID}_4`, role: "assistant", sessionID, summary: true, error: { name: "UnknownError", data: { message: "summary rejected" } },
        time: { created: 4 } }, parts: [] },
    ]

    // when
    const result = await processMessages(sessionID, context(messages))

    // then
    expect(result).toBe("Full answer")
  })

  test("#given an answer and a closing compaction's summary #when its messages are read #then only the answer is returned", async () => {
    // given
    const sessionID = "ses_compaction_summary"
    const messages = [
      { info: { id: `msg_${sessionID}_1`, role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "work" }] },
      { info: { id: `msg_${sessionID}_2`, role: "assistant", sessionID, finish: "stop", time: { created: 2 } }, parts: [{ type: "text", text: "Full answer" }] },
      { info: { id: `msg_${sessionID}_3`, role: "user", time: { created: 3 } }, parts: [{ type: "compaction" }] },
      { info: { id: `msg_${sessionID}_4`, role: "assistant", sessionID, summary: true, time: { created: 4 } }, parts: [{ type: "text", text: "Summary" }] },
    ]

    // when
    const result = await processMessages(sessionID, context(messages))

    // then
    expect(result).toBe("Full answer")
  })

  test("#given the sync prompt returned a compaction's summary #when it is read #then it is not taken for the child's reply", () => {
    // given
    const sessionID = "ses_sync_summary"
    const reply = turn(sessionID, { name: "UnknownError", data: { message: "summary rejected" } })

    // when
    const result = readSyncReply({ data: { ...reply, info: { ...reply.info, summary: true } } }, sessionID)

    // then
    expect(result).toBeUndefined()
  })

  test("#given the sync prompt reply carries the error #when it is read #then the error is returned", async () => {
    // given
    const sessionID = "ses_errored_reply"
    const reply = readSyncReply({ data: turn(sessionID, { name: "UnknownError", data: { message: ENGINE_TEXT } }) }, sessionID)

    // when
    const result = await processMessages(sessionID, context([]), reply)

    // then
    expect(result).toStartWith("Error:")
    expect(result).toContain(ENGINE_TEXT)
  })

  test("#given the child's last turn was aborted #when it is read #then its text is returned as before", async () => {
    // given
    const sessionID = "ses_aborted_history"

    // when
    const result = await processMessages(sessionID, context([turn(sessionID, { name: "MessageAbortedError", data: { message: "aborted" } })]))

    // then
    expect(result).toBe("Partial words")
  })
})
