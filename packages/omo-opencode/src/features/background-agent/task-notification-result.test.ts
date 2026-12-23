import { describe, expect, test } from "bun:test"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import type { OpencodeClient } from "./opencode-client"
import { capNotificationResult, finalAssistantText, readTaskNotificationResult } from "./task-notification-result"

describe("finalAssistantText", () => {
  test("#given a transcript ending in tool-only turns #when reading the result #then it returns the newest assistant text, without synthetic or reasoning parts", () => {
    // given
    const messages = [
      { info: { role: "user" }, parts: [{ type: "text", text: "go" }] },
      {
        info: { role: "assistant" },
        parts: [
          { type: "reasoning", text: "thinking" },
          { type: "text", text: "the answer" },
          { type: "text", text: "injected", synthetic: true },
        ],
      },
      { info: { role: "assistant" }, parts: [{ type: "tool" }] },
    ]

    // when
    const text = finalAssistantText(messages)

    // then
    expect(text).toBe("the answer")
  })

  test("#given an answer and a closing compaction's summary #when reading the result #then the answer is returned, not the summary", () => {
    // given
    const messages = [
      { info: { role: "assistant" }, parts: [{ type: "text", text: "the answer" }] },
      { info: { role: "user" }, parts: [{ type: "compaction" }] },
      { info: { role: "assistant", summary: true }, parts: [{ type: "text", text: "the summary" }] },
    ]

    // when
    const text = finalAssistantText(messages)

    // then
    expect(text).toBe("the answer")
  })

  test("#given no assistant text at all #when reading the result #then it returns undefined", () => {
    expect(finalAssistantText([{ info: { role: "user" }, parts: [{ type: "text", text: "go" }] }])).toBeUndefined()
  })
})

describe("readTaskNotificationResult", () => {
  const RUN_START = 1_000
  const prompt = (id: string, created: number) => ({ info: { id, role: "user", time: { created } }, parts: [{ type: "text", text: "work" }] })
  const answer = (id: string, created: number, text: string) => ({
    info: { id, role: "assistant", finish: "stop", time: { created, completed: created } },
    parts: [{ type: "text", text }],
  })
  const notices = (from: number) => Array.from({ length: 20 }, (_, index) => ({
    info: { id: `msg_n${index}`, role: "user", noReply: true, time: { created: from + index } },
    parts: [{ type: "text", text: "A background task finished" }],
  }))
  const earlierRun = [prompt("msg_e1", RUN_START - 20), answer("msg_e2", RUN_START - 10, "The earlier run's answer")]

  test.each([
    ["its answer, then 20 notices", [prompt("msg_1", RUN_START + 1), answer("msg_2", RUN_START + 2, "This run's answer"), ...notices(RUN_START + 10)],
      "This run's answer", 2],
    ["an earlier run's answer behind its own answer and 20 notices",
      [...earlierRun, prompt("msg_1", RUN_START + 1), answer("msg_2", RUN_START + 2, "This run's answer"), ...notices(RUN_START + 10)],
      "This run's answer", 2],
    ["an earlier run's answer behind 20 notices and no answer of its own", [...earlierRun, prompt("msg_1", RUN_START + 1), ...notices(RUN_START + 10)],
      undefined, 2],
    ["its answer among its newest messages", [...earlierRun, prompt("msg_1", RUN_START + 1), answer("msg_2", RUN_START + 2, "This run's answer")],
      "This run's answer", 1],
  ])("#given a run with %s #when its notice reads the result #then it finds only this run's answer, reading the whole history at most once", async (_name, history, expected, reads) => {
    // given
    const limits: Array<number | undefined> = []
    const client = unsafeTestValue<OpencodeClient>({
      session: {
        messages: async (request: { query?: { limit?: number } }) => {
          const limit = request.query?.limit
          limits.push(limit)
          return { data: limit === undefined ? history : history.slice(-limit) }
        },
      },
    })

    // when
    const result = await readTaskNotificationResult(client, "ses_child", "/tmp", { since: RUN_START, until: RUN_START + 100 })

    // then
    expect(result?.text).toBe(expected)
    expect(limits).toHaveLength(reads)
    expect(limits.slice(1)).toEqual(reads > 1 ? [undefined] : [])
  })
})

describe("capNotificationResult", () => {
  test("#given a result over the cap #when capping #then it is cut and marked truncated", () => {
    // when
    const capped = capNotificationResult("x".repeat(30), 10)

    // then
    expect(capped.truncated).toBe(true)
    expect(capped.text.startsWith("x".repeat(10))).toBe(true)
    expect(capped.text).toContain("20 more characters")
  })

  test("#given a result within the cap #when capping #then it is returned whole", () => {
    expect(capNotificationResult("short", 10)).toEqual({ text: "short", truncated: false })
  })
})
