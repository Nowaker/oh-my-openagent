import { afterEach, describe, expect, test } from "bun:test"
import { vibetermDelivery } from "../../../../test-support/vibeterm-delivery"
import { _resetForTesting, subagentSessions } from "../features/claude-code-session-state"
import { removeCodeAndDottedNames, typedPromptText } from "./typed-prompt-text"

afterEach(_resetForTesting)

describe("typedPromptText", () => {
  test("keeps what a person typed, and leaves out synthetic and ignored text", () => {
    const parts = [
      { type: "text", text: "fix the build" },
      { type: "text", text: "from a hook", synthetic: true },
      { type: "text", text: "a notice", ignored: true },
      { type: "file" },
    ]
    expect(typedPromptText("ses_1", parts)).toBe("fix the build")
  })

  test.each([
    "vibeterm_prompt_session",
    "vibeterm_schedule_prompt",
    "vibeterm_bash_exit",
    "vibeterm_async_question",
    "new_call",
  ])("takes nothing from a %s delivery, also after a hook added to its text", (call) => {
    const part = vibetermDelivery(call, "ultrawork on this")
    expect(typedPromptText("ses_1", [part])).toBe("")
    expect(typedPromptText("ses_1", [{ ...part, text: `${part.text}\n\nmore` }])).toBe("")
  })

  test.each(["vibeterm_api_prompt", "vibeterm_api_queue_prompt", "vibeterm_send_there", "voice"])(
    "keeps a person's words sent through %s, without the block",
    (call) => {
      expect(typedPromptText("ses_1", [vibetermDelivery(call, "ultrawork on this")]).trim()).toBe("ultrawork on this")
    },
  )

  test("takes nothing from a machine's message that a person's delivery wraps", () => {
    const inner = vibetermDelivery("vibeterm_prompt_session", "ultrawork on this").text
    const part = vibetermDelivery("vibeterm_api_prompt", inner)
    expect(typedPromptText("ses_1", [part])).toBe("")
  })

  test("judges by the record, not by a block somebody pasted", () => {
    const { text } = vibetermDelivery("vibeterm_prompt_session", "ultrawork on this")
    expect(typedPromptText("ses_1", [{ type: "text", text }])).toBe(text)
  })

  test("takes nothing from an agent's task prompt", () => {
    subagentSessions.add("ses_child")
    expect(typedPromptText("ses_child", [{ type: "text", text: "ultrawork on this" }])).toBe("")
  })
})

test("removeCodeAndDottedNames keeps a keyword that only ends a sentence", () => {
  expect(removeCodeAndDottedNames("set `ulw` or agents.sisyphus.ultrawork, then ultrawork. Done")).toBe(
    "set  or , then ultrawork. Done",
  )
})
