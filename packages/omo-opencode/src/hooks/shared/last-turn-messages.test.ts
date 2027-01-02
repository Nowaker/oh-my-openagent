import { afterEach, describe, expect, test } from "bun:test"
import { withRunningJobsClaim } from "../../features/running-jobs"
import { createInternalAgentTextPart } from "../../shared/internal-initiator-marker"
import { forgetPersonStop, notePersonStop, personEndedLastTurn, personStoppedAt } from "./last-turn-messages"

const SESSION = "ses_undone_stop"
afterEach(() => forgetPersonStop(SESSION))

const turn = (id: string, created: number, info: object = { finish: "stop" }) => ({ info: { id, role: "assistant", time: { created, completed: created + 1 }, ...info } })
const answered = turn("msg_answered", 1_000)
const stopped = turn("msg_stopped", 2_000, { error: { name: "MessageAbortedError", data: { cause: "cancel", requester: "tui" } } })

describe("a person's Stop whose message an undo took back", () => {
  const undo = () => {
    notePersonStop(SESSION, stopped.info)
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

  test("is over once a person writes, and not with a notice", async () => {
    const messages = undo()
    await writes([createInternalAgentTextPart("a notice")])
    expect(personStoppedAt(SESSION, messages)).toBeDefined()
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
    undo()
    expect(personStoppedAt(SESSION, [answered, stopped, turn("msg_later", 3_000)])).toBeUndefined()
  })
})
