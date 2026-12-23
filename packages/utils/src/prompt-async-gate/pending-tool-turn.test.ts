/// <reference types="bun-types" />

// allow: SIZE_OK - pending tool-turn tests share one prompt-gate state machine fixture; this release adds narrow regressions and future edits should split by gate state.

import { describe, expect, test } from "bun:test"
import { OMO_INTERNAL_INITIATOR_MARKER, OMO_INTERNAL_NOREPLY_MARKER } from "../internal-initiator-marker"
import { latestAssistantTurnBlocksInternalPrompt } from "./pending-tool-turn"

const NOREPLY_TAIL_TEXT = `notification\n${OMO_INTERNAL_INITIATOR_MARKER}\n${OMO_INTERNAL_NOREPLY_MARKER}`
const REPLY_EXPECTING_TAIL_TEXT = `continue\n${OMO_INTERNAL_INITIATOR_MARKER}`

describe("latestAssistantTurnBlocksInternalPrompt", () => {
  test("#given completed assistant question tool has no real user answer #when checking prompt safety #then internal prompts stay blocked", () => {
    // given
    const messages = [
      {
        info: {
          role: "user",
          time: { created: 1000 },
        },
        parts: [{ type: "text", text: "start" }],
      },
      {
        info: {
          role: "assistant",
          finish: "tool-calls",
          time: { created: 2000, completed: 3000 },
        },
        parts: [
          {
            type: "tool_use",
            name: "question",
            state: { status: "error" },
          },
        ],
      },
    ]

    // when
    const blocks = latestAssistantTurnBlocksInternalPrompt(messages)

    // then
    expect(blocks).toBe(true)
  })

  test("#given internal wake follows an unanswered question #when checking prompt safety #then the internal wake does not count as an answer", () => {
    // given
    const messages = [
      {
        info: {
          role: "assistant",
          finish: "tool-calls",
          time: { created: 2000, completed: 3000 },
        },
        parts: [
          {
            type: "tool-invocation",
            toolName: "question",
            state: { status: "error" },
          },
        ],
      },
      {
        info: {
          role: "user",
          time: { created: 4000 },
        },
        parts: [{ type: "text", text: "wake\n<!-- OMO_INTERNAL_INITIATOR -->" }],
      },
    ]

    // when
    const blocks = latestAssistantTurnBlocksInternalPrompt(messages)

    // then
    expect(blocks).toBe(true)
  })

  test("#given opencode question tool field has no real user answer #when checking prompt safety #then internal prompts stay blocked", () => {
    // given
    const messages = [
      {
        info: {
          role: "assistant",
          finish: "tool-calls",
          time: { created: 2000, completed: 3000 },
        },
        parts: [
          {
            type: "tool",
            tool: "question",
            state: { status: "error" },
          },
        ],
      },
      {
        info: {
          role: "user",
          time: { created: 4000 },
        },
        parts: [{ type: "text", text: "wake\n<!-- OMO_INTERNAL_INITIATOR -->" }],
      },
    ]

    // when
    const blocks = latestAssistantTurnBlocksInternalPrompt(messages)

    // then
    expect(blocks).toBe(true)
  })

  test("#given opencode ask-user-question tool field has no real user answer #when checking prompt safety #then internal prompts stay blocked", () => {
    // given
    const messages = [
      {
        info: {
          role: "assistant",
          finish: "tool-calls",
          time: { created: 2000, completed: 3000 },
        },
        parts: [
          {
            type: "tool",
            tool: "ask_user_question",
            state: { status: "error" },
          },
        ],
      },
      {
        info: {
          role: "user",
          time: { created: 4000 },
        },
        parts: [{ type: "text", text: "wake\n<!-- OMO_INTERNAL_INITIATOR -->" }],
      },
    ]

    // when
    const blocks = latestAssistantTurnBlocksInternalPrompt(messages)

    // then
    expect(blocks).toBe(true)
  })

  test("#given answered question tool completed #when checking prompt safety #then internal prompts are not blocked by that question", () => {
    // given
    const messages = [
      {
        info: {
          role: "assistant",
          finish: "tool-calls",
          time: { created: 2000, completed: 3000 },
        },
        parts: [
          {
            type: "tool",
            tool: "question",
            state: {
              status: "completed",
              output: 'User has answered your questions: "format"="Flat codex:sess_abc".',
            },
          },
        ],
      },
    ]

    // when
    const blocks = latestAssistantTurnBlocksInternalPrompt(messages)

    // then
    expect(blocks).toBe(false)
  })

  test("#given real user answer follows a question #when checking prompt safety #then internal prompts are not blocked by that question", () => {
    // given
    const messages = [
      {
        info: {
          role: "assistant",
          finish: "tool-calls",
          time: { created: 2000, completed: 3000 },
        },
        parts: [
          {
            type: "tool_use",
            name: "question",
            state: { status: "error" },
          },
        ],
      },
      {
        info: {
          role: "user",
          time: { created: 4000 },
        },
        parts: [{ type: "text", text: "continue without the question tool" }],
      },
    ]

    // when
    const blocks = latestAssistantTurnBlocksInternalPrompt(messages)

    // then
    expect(blocks).toBe(false)
  })

  test("#given completed assistant is followed by an orphaned reply-required internal wake #when checking prompt safety #then internal prompts are admitted", () => {
    // given
    const messages = [
      {
        info: {
          role: "assistant",
          finish: "stop",
          time: { created: 1000, completed: 2000 },
        },
        parts: [{ type: "text", text: "working" }],
      },
      {
        info: {
          role: "user",
          time: { created: 3000 },
        },
        parts: [{ type: "text", text: "continue\n<!-- OMO_INTERNAL_INITIATOR -->", synthetic: true }],
      },
    ]

    // when
    const blocks = latestAssistantTurnBlocksInternalPrompt(messages)

    // then
    expect(blocks).toBe(false)
  })

  test("#given internal continuation gets only an empty unknown assistant turn #when checking prompt safety #then internal prompts stay blocked", () => {
    // given
    const messages = [
      {
        info: {
          role: "user",
          time: { created: 1000 },
        },
        parts: [{ type: "text", text: "continue\n<!-- OMO_INTERNAL_INITIATOR -->", synthetic: true }],
      },
      {
        info: {
          role: "assistant",
          finish: "unknown",
          time: { created: 2000, completed: 3000 },
        },
        parts: [{ type: "step-start" }, { type: "step-finish", reason: "unknown" }],
      },
    ]

    // when
    const blocks = latestAssistantTurnBlocksInternalPrompt(messages)

    // then
    expect(blocks).toBe(true)
  })

  test("#given internal continuation receives assistant text #when checking prompt safety #then internal prompts are not blocked", () => {
    // given
    const messages = [
      {
        info: {
          role: "user",
          time: { created: 1000 },
        },
        parts: [{ type: "text", text: "continue\n<!-- OMO_INTERNAL_INITIATOR -->", synthetic: true }],
      },
      {
        info: {
          role: "assistant",
          finish: "unknown",
          time: { created: 2000, completed: 3000 },
        },
        parts: [
          { type: "step-start" },
          { type: "text", text: "I will keep working." },
          { type: "step-finish", reason: "unknown" },
        ],
      },
    ]

    // when
    const blocks = latestAssistantTurnBlocksInternalPrompt(messages)

    // then
    expect(blocks).toBe(false)
  })

  test("#given a completed assistant is followed by a noReply notification tail #when checking prompt safety #then internal prompts are not blocked", () => {
    // given
    const messages = [
      {
        info: {
          role: "assistant",
          finish: "stop",
          time: { created: 1000, completed: 2000 },
        },
        parts: [{ type: "text", text: "done with the work" }],
      },
      {
        info: {
          role: "user",
          time: { created: 3000 },
        },
        parts: [{ type: "text", text: NOREPLY_TAIL_TEXT, synthetic: true }],
      },
    ]

    // when
    const blocks = latestAssistantTurnBlocksInternalPrompt(messages)

    // then
    expect(blocks).toBe(false)
  })

  test("#given a completed assistant is followed by several stacked noReply notification tails #when checking prompt safety #then internal prompts are not blocked", () => {
    // given
    const messages = [
      {
        info: {
          role: "assistant",
          finish: "stop",
          time: { created: 1000, completed: 2000 },
        },
        parts: [{ type: "text", text: "fired the background tasks" }],
      },
      {
        info: { role: "user", time: { created: 3000 } },
        parts: [{ type: "text", text: NOREPLY_TAIL_TEXT, synthetic: true }],
      },
      {
        info: { role: "user", time: { created: 4000 } },
        parts: [{ type: "text", text: NOREPLY_TAIL_TEXT, synthetic: true }],
      },
    ]

    // when
    const blocks = latestAssistantTurnBlocksInternalPrompt(messages)

    // then
    expect(blocks).toBe(false)
  })

  test("#given a reply-expecting internal tail sits behind a noReply tail after completion #when checking prompt safety #then internal prompts are admitted", () => {
    // given
    const messages = [
      {
        info: {
          role: "assistant",
          finish: "stop",
          time: { created: 1000, completed: 2000 },
        },
        parts: [{ type: "text", text: "working" }],
      },
      {
        info: { role: "user", time: { created: 3000 } },
        parts: [{ type: "text", text: REPLY_EXPECTING_TAIL_TEXT, synthetic: true }],
      },
      {
        info: { role: "user", time: { created: 4000 } },
        parts: [{ type: "text", text: NOREPLY_TAIL_TEXT, synthetic: true }],
      },
    ]

    // when
    const blocks = latestAssistantTurnBlocksInternalPrompt(messages)

    // then
    expect(blocks).toBe(false)
  })

  test("#given an actively waiting assistant sits behind a noReply tail #when checking prompt safety #then internal prompts stay blocked", () => {
    // given
    const messages = [
      {
        info: {
          role: "assistant",
          finish: "tool-calls",
          time: { created: 1000 },
        },
        parts: [{ type: "tool", tool: "bash", state: { status: "running" } }],
      },
      {
        info: { role: "user", time: { created: 3000 } },
        parts: [{ type: "text", text: NOREPLY_TAIL_TEXT, synthetic: true }],
      },
    ]

    // when
    const blocks = latestAssistantTurnBlocksInternalPrompt(messages)

    // then
    expect(blocks).toBe(true)
  })

  test("#given a fork's copied history ends on a failed tool, then its unanswered launch prompt #when checking prompt safety #then internal prompts are not blocked", () => {
    // given
    const messages = [
      { info: { role: "user", time: { created: 1000 } }, parts: [{ type: "text", text: "Review the diff" }] },
      {
        info: { role: "assistant", finish: "tool-calls", time: { created: 2000, completed: 3000 } },
        parts: [{ type: "tool", tool: "bash", state: { status: "error", error: "exit 1" } }],
      },
      {
        info: { role: "user", time: { created: 4000 } },
        parts: [{ type: "text", text: `Launch prompt\n${OMO_INTERNAL_INITIATOR_MARKER}` }],
      },
    ]

    // when
    const blocks = latestAssistantTurnBlocksInternalPrompt(messages)

    // then
    expect(blocks).toBe(false)
  })

  test("#given an unanswered question tool that ended in an error #when checking prompt safety #then internal prompts stay blocked", () => {
    // given
    const messages = [
      {
        info: { role: "assistant", finish: "tool-calls", time: { created: 2000, completed: 3000 } },
        parts: [{ type: "tool", tool: "question", state: { status: "error" } }],
      },
    ]

    // when
    const blocks = latestAssistantTurnBlocksInternalPrompt(messages)

    // then
    expect(blocks).toBe(true)
  })

  describe("a tool call the user stopped", () => {
    const REJECTED = "The user rejected permission to use this specific tool call."
    const turnEndingOn = (state: Record<string, unknown>, tool = "bash") => [
      {
        info: { role: "assistant", finish: "tool-calls", time: { created: 2000, completed: 3000 } },
        parts: [{ type: "tool", tool, state: { status: "error", ...state } }],
      },
    ]

    test("#given a turn that ended on a rejected permission #when checking prompt safety #then internal prompts stay blocked", () => {
      expect(latestAssistantTurnBlocksInternalPrompt(turnEndingOn({ error: REJECTED }))).toBe(true)
    })

    test("#given a turn that ended on a tool call stopped with ESC #when checking prompt safety #then internal prompts stay blocked", () => {
      const messages = turnEndingOn({ error: "Tool execution aborted", metadata: { interrupted: true } })
      expect(latestAssistantTurnBlocksInternalPrompt(messages)).toBe(true)
    })

    test("#given a turn that ended on a question the user dismissed inside another tool #when checking prompt safety #then internal prompts stay blocked", () => {
      const messages = turnEndingOn({ error: "The user dismissed this question" }, "plan_exit")
      expect(latestAssistantTurnBlocksInternalPrompt(messages)).toBe(true)
    })

    test("#given a turn that ended on a subtask command stopped with ESC #when checking prompt safety #then internal prompts stay blocked", () => {
      expect(latestAssistantTurnBlocksInternalPrompt(turnEndingOn({ error: "Cancelled" }, "task"))).toBe(true)
    })

    test("#given a turn that ended on another tool failing with the text Cancelled #when checking prompt safety #then internal prompts are not blocked", () => {
      expect(latestAssistantTurnBlocksInternalPrompt(turnEndingOn({ error: "Cancelled" }, "mcp_deploy"))).toBe(false)
    })

    test("#given a permission rejected with feedback #when checking prompt safety #then internal prompts are not blocked", () => {
      const messages = turnEndingOn({ error: `${REJECTED.slice(0, -1)} with the following feedback: use rg instead` })
      expect(latestAssistantTurnBlocksInternalPrompt(messages)).toBe(false)
    })

    test("#given a real user message after a rejected permission #when checking prompt safety #then internal prompts are not blocked", () => {
      const messages = [
        ...turnEndingOn({ error: REJECTED }),
        { info: { role: "user", time: { created: 4000 } }, parts: [{ type: "text", text: "Carry on without it" }] },
      ]
      expect(latestAssistantTurnBlocksInternalPrompt(messages)).toBe(false)
    })
  })
})
