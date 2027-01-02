import { afterEach, describe, expect, test } from "bun:test"
import { withRunningJobsClaim } from "../../features/running-jobs"
import { createInternalAgentTextPart } from "../../shared/internal-initiator-marker"
import { vibetermDelivery } from "../../../../../test-support/vibeterm-delivery"
import { forgetPersonStop, notePersonStop, notePersonStopRemoved, personEndedLastTurn, personStoppedAt } from "./last-turn-messages"

const SESSION = "ses_undone_stop"
afterEach(() => forgetPersonStop(SESSION))

const turn = (id: string, created: number, info: object = { finish: "stop" }) => ({ info: { id, role: "assistant", time: { created, completed: created + 1 }, ...info } })
const answered = turn("msg_answered", 1_000)
const stopped = turn("msg_stopped", 2_000, { error: { name: "MessageAbortedError", data: { cause: "cancel", requester: "tui" } } })

describe("a person's Stop whose message an undo took back", () => {
  const undo = () => {
    notePersonStop(SESSION, stopped.info)
    notePersonStopRemoved(SESSION, stopped.info.id)
    return [answered]
  }
  const writes = (parts: Array<{ type: string; text: string }>) =>
    withRunningJobsClaim({ claimSession: () => undefined }, async () => {})({ sessionID: SESSION }, { parts })

  test("still counts, for what came in before it and for automatic prompts", () => {
    const at = Date.now()
    const messages = undo()
    expect(personStoppedAt(SESSION, messages)).toBeGreaterThanOrEqual(at)
    expect(personEndedLastTurn(SESSION, messages)).toBe(true)
  })

  test.each([["a notice", createInternalAgentTextPart("a notice")], ["another session's message", vibetermDelivery("vibeterm_prompt_session", "go on")],
    ["a schedule's", vibetermDelivery("vibeterm_schedule_prompt", "go on")], ["one from a sender nobody knows", vibetermDelivery("new_call", "go on")]])("is not over with %s", async (_name, part) => {
    const messages = undo()
    await writes([part])
    expect(personStoppedAt(SESSION, messages)).toBeDefined()
  })

  test.each(["vibeterm_api_prompt", "vibeterm_async_question", "vt-paste-terminal"])("is over with a person's words that came through %s", async (call) => {
    const messages = undo()
    await writes([vibetermDelivery(call, "go on")])
    expect(personStoppedAt(SESSION, messages)).toBeUndefined()
  })

  test("is over once a person writes", async () => {
    const messages = undo()
    await writes([{ type: "text", text: "go on" }])
    expect(personStoppedAt(SESSION, messages)).toBeUndefined()
    expect(personEndedLastTurn(SESSION, messages)).toBe(false)
  })

  test("leaves a turn that began since free to be continued, but not what came in before the Stop", () => {
    const messages = [...undo(), turn("msg_later", Date.now() + 1_000)]
    expect(personEndedLastTurn(SESSION, messages)).toBe(false)
    expect(personStoppedAt(SESSION, messages)).toBeDefined()
  })

  test("says nothing of a Stop that is still in the history with a later turn behind it", () => {
    notePersonStop(SESSION, stopped.info)
    expect(personStoppedAt(SESSION, [answered, stopped, turn("msg_later", 3_000)])).toBeUndefined()
    // Nor when only the newest messages were read.
    notePersonStopRemoved(SESSION, "msg_another")
    expect(personStoppedAt(SESSION, [turn("msg_later", 3_000)])).toBeUndefined()
  })
})
