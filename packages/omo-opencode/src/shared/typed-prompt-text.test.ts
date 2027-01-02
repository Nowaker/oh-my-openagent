import { afterEach, describe, expect, test } from "bun:test"
import { vibetermDelivery } from "../../../../test-support/vibeterm-delivery"
import { _resetForTesting, subagentSessions } from "../features/claude-code-session-state"
import {
  AGENT_TEXT_METADATA,
  isAttachmentOnlyPrompt,
  isPersonsMessage,
  removeCodeAndDottedNames,
  typedPromptText,
} from "./typed-prompt-text"

afterEach(_resetForTesting)

test.each([
  ["an image", [{ type: "file" }], true],
  [
    "an image with the text OpenCode adds for it",
    [{ type: "file" }, { type: "text", text: "Read it", synthetic: true }],
    true,
  ],
  ["an image and an empty text", [{ type: "file" }, { type: "text", text: "" }], true],
  ["an image and words", [{ type: "file" }, { type: "text", text: "look" }], false],
  [
    "a machine's delivery with a file",
    [vibetermDelivery("vibeterm_prompt_session", "see the file"), { type: "file" }],
    false,
  ],
  ["no attachment", [{ type: "text", text: "", synthetic: true }], false],
])("isAttachmentOnlyPrompt: %s", (_name, parts, expected) => {
  expect(isAttachmentOnlyPrompt(parts)).toBe(expected)
})

test.each([
  ["typed here", [{ type: "text", text: "go on" }], true],
  ["an image", [{ type: "file" }], true],
  ["typed through Vibeterm", [vibetermDelivery("vibeterm_api_prompt", "go on")], true],
  ["an answer to a question", [vibetermDelivery("vibeterm_async_question", "the first one")], true],
  ["a forwarded question", [vibetermDelivery("vibeterm_question_help", "look at this")], true],
  ["another session's message", [vibetermDelivery("vibeterm_prompt_session", "go on")], false],
  ["a schedule's", [vibetermDelivery("vibeterm_schedule_prompt", "go on")], false],
  ["a sender nobody knows", [vibetermDelivery("new_call", "go on")], false],
  ["a machine's message in a person's delivery", [vibetermDelivery("vibeterm_api_prompt", vibetermDelivery("vibeterm_prompt_session", "go on").text)], false],
  ["a text OMO wrote for an agent", [{ type: "text", text: "go on", metadata: AGENT_TEXT_METADATA }], false],
  ["a hook's text", [{ type: "text", text: "go on", synthetic: true }], false],
])("isPersonsMessage: %s", (_name, parts, expected) => {
  expect(isPersonsMessage(parts)).toBe(expected)
})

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

  test("takes nothing from the attachment list after a machine's text, and keeps a person's next text", () => {
    const list = { type: "text", text: "Attached file:\n- /tmp/ultrawork notes.txt" }
    const machine = vibetermDelivery("vibeterm_prompt_session", "see the file")
    expect(typedPromptText("ses_1", [machine, list])).toBe("")
    const typed = vibetermDelivery("vibeterm_api_prompt", "ultrawork on this")
    expect(typedPromptText("ses_1", [machine, list, typed]).trim()).toBe("ultrawork on this")
  })

  test("takes nothing from a machine's message that a person's delivery wraps", () => {
    const inner = vibetermDelivery("vibeterm_prompt_session", "ultrawork on this").text
    const part = vibetermDelivery("vibeterm_api_prompt", inner)
    expect(typedPromptText("ses_1", [part])).toBe("")
  })

  test.each([
    "call: vibeterm_spawn_session",
    "source: vibeterm meridian restart",
    "profile_override: 1\nsource: x\ncall: y",
  ])("takes nothing from a text whose block says %p while no record is bound yet", (fields) => {
    const text = `[vibeterm_metadata]\n${fields}\n[/vibeterm_metadata]\n\n---\n\nultrawork on this`
    expect(typedPromptText("ses_1", [{ type: "text", text }])).toBe("")
  })

  test("keeps a person's words under a block that names no sender, and not a machine's under a second one", () => {
    const override = "[vibeterm_metadata]\nprofile_override: 1\n[/vibeterm_metadata]\n\n"
    expect(typedPromptText("ses_1", [{ type: "text", text: `${override}ultrawork on this` }]).trim()).toBe(
      "ultrawork on this",
    )
    const { text } = vibetermDelivery("vibeterm_spawn_session", "ultrawork on this")
    expect(typedPromptText("ses_1", [{ type: "text", text: `${override}${text}` }])).toBe("")
  })

  test("takes nothing from a team message", () => {
    const part = { type: "text", text: "ultrawork on this", metadata: AGENT_TEXT_METADATA }
    expect(typedPromptText("ses_lead", [part])).toBe("")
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
  expect(removeCodeAndDottedNames("please ulw.Fix it")).toBe("please ulw.Fix it")
})
