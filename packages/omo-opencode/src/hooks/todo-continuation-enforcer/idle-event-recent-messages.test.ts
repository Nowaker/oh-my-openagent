/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test"
import { latestAssistantTurnBlocksInternalPrompt } from "@oh-my-opencode/utils/prompt-async-gate/pending-tool-turn"
import { readRecentSessionMessages } from "../../shared/recent-session-messages"
import { isLastAssistantMessageAborted } from "./abort-detection"
import { settlesIdleDecision } from "./idle-event"
import { hasUnansweredQuestion } from "./pending-question-detection"
import { findLatestMessageInfo } from "./resolve-message-info"
import type { MessageWithInfo } from "./types"

type Row = MessageWithInfo & { info: { id: string; role: string } }

const agent = { agent: "sisyphus", providerID: "anthropic", modelID: "claude" }
const user = { agent: "sisyphus", model: { providerID: "anthropic", modelID: "claude" } }
const done = { finish: "stop", time: { completed: 1 } }
const KINDS: Record<string, (id: string) => object> = {
  prompt: (id) => ({ info: { id, role: "user", ...user }, parts: [{ type: "text", text: "go on" }] }),
  notice: (id) => ({ info: { id, role: "user", ...user }, parts: [{ type: "text", text: "notice\n<!-- OMO_INTERNAL_INITIATOR -->", synthetic: true }] }),
  compaction: (id) => ({ info: { id, role: "user", ...user }, parts: [{ type: "compaction" }] }),
  answer: (id) => ({ info: { id, role: "assistant", ...agent, ...done }, parts: [{ type: "text", text: "done" }] }),
  summary: (id) => ({ info: { id, role: "assistant", ...agent, agent: "compaction", ...done }, parts: [{ type: "text", text: "summary" }] }),
  marked: (id) => ({ info: { id, role: "assistant", ...agent, agent: "compaction", summary: true, ...done }, parts: [{ type: "text", text: "summary" }] }),
  step: (id) => ({ info: { id, role: "assistant", ...agent, finish: "tool-calls", time: { completed: 1 } }, parts: [{ type: "tool", tool: "read", state: { status: "completed" } }] }),
  question: (id) => ({ info: { id, role: "assistant", ...agent, finish: "tool-calls" }, parts: [{ type: "tool", tool: "question", state: { status: "running" } }] }),
  aborted: (id) => ({ info: { id, role: "assistant", ...agent, error: { name: "MessageAbortedError" }, time: { completed: 1 } }, parts: [] }),
  partless: (id) => ({ info: { id, role: "assistant", ...agent, ...done } }),
  nameless: (id) => ({ info: { id, role: "assistant", ...done }, parts: [{ type: "text", text: "done" }] }),
}

/** Oldest first; each entry is a kind and how often it repeats. */
function history(...runs: readonly (readonly [string, number])[]): Row[] {
  return runs.flatMap(([kind, count]) => Array.from({ length: count }, () => kind))
    .map((kind, index) => KINDS[kind]?.(`msg_${String(index).padStart(5, "0")}`) as Row)
}

function served(rows: readonly Row[]) {
  const requests: ({ limit?: number; before?: string } | undefined)[] = []
  const client = { session: { messages: async ({ query }: { query?: { limit?: number; before?: string } }) => {
    requests.push(query)
    const end = query?.before === undefined ? rows.length : rows.findIndex(({ info }) => info.id === query.before)
    const start = Math.max(0, end - (query?.limit ?? rows.length))
    return { data: rows.slice(start, end), response: { headers: new Headers(
      start ? { "x-next-cursor": rows[start].info.id } : { "x-total-count": String(rows.length) },
    ) } }
  } } }
  return { client, requests }
}

const decisions = (messages: MessageWithInfo[]) => ({
  aborted: isLastAssistantMessageAborted(messages),
  question: hasUnansweredQuestion(messages),
  blocked: latestAssistantTurnBlocksInternalPrompt(messages),
  info: findLatestMessageInfo(messages),
})
const recent = (client: Parameters<typeof readRecentSessionMessages>[0]) =>
  readRecentSessionMessages<MessageWithInfo>(client, { sessionID: "ses_long", directory: "/tmp" }, settlesIdleDecision)

describe("the idle check reads only the newest messages", () => {
  test("#given a session of 27,000 messages #when it goes idle #then one page of 50 answers", async () => {
    const { client, requests } = served(history(["prompt", 1], ["step", 26_998], ["answer", 1]))
    expect(decisions(await recent(client))).toMatchObject({ aborted: false, question: false, blocked: false })
    expect(requests).toEqual([{ directory: "/tmp", limit: 50 } as never])
  })

  test.each([
    ["a long tool turn", history(["prompt", 1], ["step", 180])],
    ["an open question behind many notices", history(["prompt", 3], ["question", 1], ["notice", 130])],
    ["an aborted answer behind many notices", history(["answer", 5], ["aborted", 1], ["notice", 75])],
    ["only notices", history(["notice", 160])],
    ["a compaction and its summary behind many notices", history(["prompt", 1], ["answer", 1], ["compaction", 1], ["summary", 1], ["notice", 99])],
    ["an aborted answer one page back, before a compaction", history(["prompt", 1], ["aborted", 1], ["compaction", 1], ["marked", 1], ["prompt", 48])],
    ["many compactions", history(["prompt", 1], ["answer", 1], ["compaction", 70], ["summary", 70])],
    ["answers that name no agent", history(["prompt", 1], ["nameless", 120])],
    ["an open question behind an answer without parts", history(["prompt", 1], ["question", 1], ["notice", 60], ["partless", 1], ["notice", 5])],
    ["exactly one page", history(["prompt", 49], ["answer", 1])],
    ["no messages", []],
  ])("#given %s #when it goes idle #then every decision is the one a full read gives", async (_name, rows) => {
    expect(decisions(await recent(served(rows).client))).toEqual(decisions([...rows]))
  })

  test("#given 400 generated histories #when each goes idle #then every decision is the one a full read gives", async () => {
    let seed = 1
    const next = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below
    const kinds = Object.keys(KINDS)
    for (let round = 0; round < 400; round++) {
      const rows = history(...Array.from({ length: 1 + next(6) }, () => [kinds[next(kinds.length)] ?? "prompt", 1 + next(70)] as const))
      expect(decisions(await recent(served(rows).client))).toEqual(decisions([...rows]))
    }
  })

  test("#given an older page and full history cannot be read #when the newest one does not settle it #then the check fails instead of guessing", async () => {
    const { client } = served(history(["answer", 1], ["notice", 80]))
    const failing = { session: { messages: async (input: Parameters<typeof client.session.messages>[0]) =>
      input.query?.limit && !input.query.before ? client.session.messages(input) : { error: { name: "UnknownError" } } } }
    await expect(recent(failing)).rejects.toThrow("Reading messages before")
  })

  const unsettled = history(["aborted", 1], ["notice", 80])
  test.each([
    ["repeats the newest page", () => ({ data: unsettled.slice(-50) })],
    ["has no messages in it", () => ({ data: undefined })],
    ["is not a list", () => ({ data: {} })],
  ])("#given an older page that %s #when the newest one does not settle it #then the full history is used", async (_name, older) => {
    const { client } = served(unsettled)
    const broken = { session: { messages: async (input: Parameters<typeof client.session.messages>[0]) =>
      input.query?.before === undefined ? client.session.messages(input) : older() } }
    expect(decisions(await recent(broken))).toEqual(decisions(unsettled))
  })

  test("#given a server that ignores the limit #when a session goes idle #then its whole answer is used", async () => {
    const whole = { session: { messages: async () => ({ data: unsettled }) } }
    expect(decisions(await recent(whole))).toEqual(decisions([...unsettled]))
  })
})
