/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { latestAssistantTurnBlocksInternalPrompt, readPromptHistorySafety } from "./prompt-async-gate/pending-tool-turn"

type Row = { info: { id: string; role: string; finish?: string; time?: { completed: number } }; parts: Record<string, unknown>[] }
type Query = { limit?: number; before?: string }

const KINDS: Record<string, (id: string) => Row> = {
  prompt: (id) => ({ info: { id, role: "user" }, parts: [{ type: "text", text: "go on" }] }),
  notice: (id) => ({ info: { id, role: "user" }, parts: [{ type: "text", text: "notice\n<!-- OMO_INTERNAL_INITIATOR -->", synthetic: true }] }),
  answer: (id) => ({ info: { id, role: "assistant", finish: "stop", time: { completed: 1 } }, parts: [{ type: "text", text: "done" }] }),
  question: (id) => ({ info: { id, role: "assistant", finish: "tool-calls" }, parts: [{ type: "tool", tool: "question", state: { status: "running" } }] }),
  running: (id) => ({ info: { id, role: "assistant", finish: "tool-calls" }, parts: [{ type: "tool", tool: "bash", state: { status: "running" } }] }),
}

/** Oldest first; each entry is a kind and how often it repeats. */
const history = (...runs: readonly (readonly [string, number])[]) =>
  runs.flatMap(([kind, count]) => Array.from({ length: count }, () => kind))
    .map((kind, index) => (KINDS[kind] ?? KINDS.prompt!)(`msg_${String(index).padStart(5, "0")}`))

function served(rows: readonly Row[], answer?: (query: Query) => unknown) {
  const requests: Query[] = []
  const messages = async ({ query }: { query: Query }) => {
    requests.push({ limit: query.limit, before: query.before })
    const other = answer?.(query)
    if (other !== undefined) return other
    const end = query.before === undefined ? rows.length : rows.findIndex(({ info }) => info.id === query.before)
    return { data: rows.slice(query.limit === undefined ? 0 : Math.max(0, end - query.limit), end) }
  }
  const safety = (query: Record<string, unknown> = { directory: "/tmp" }) => readPromptHistorySafety({
    client: { session: { messages } } as never, sessionID: "ses_long", input: { query }, sessionName: "promptAsync", source: "test", timeoutMs: 5_000 })
  return { requests, safety }
}
const fullRead = (rows: readonly Row[]) => (latestAssistantTurnBlocksInternalPrompt([...rows]) ? "blocked" : "safe")

describe("the history check before an internal prompt", () => {
  test("#given a session of 27,000 messages #when no limit is set #then one page of 50 answers", async () => {
    const { requests, safety } = served(history(["prompt", 1], ["answer", 26_999]))
    expect(await safety()).toBe("safe")
    expect(requests).toEqual([{ limit: 50, before: undefined }])
  })

  test("#given an open question behind 130 notices #when no limit is set #then older pages are read until it is found", async () => {
    const { requests, safety } = served(history(["prompt", 500], ["question", 1], ["notice", 130]))
    expect(await safety()).toBe("blocked")
    expect(requests.map(({ limit }) => limit)).toEqual([50, 50, 50])
  })

  test("#given 400 generated histories #when each is checked #then the answer is the one a full read gives", async () => {
    let seed = 1
    const next = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below
    const kinds = Object.keys(KINDS)
    for (let round = 0; round < 400; round++) {
      const rows = history(...Array.from({ length: next(6) }, () => [kinds[next(kinds.length)] ?? "prompt", 1 + next(70)] as const))
      expect(await served(rows).safety()).toBe(fullRead(rows))
    }
  })

  test.each([
    ["fails", () => ({ error: { name: "UnknownError" } })],
    ["repeats the newest one", () => ({ data: history(["notice", 200]).slice(150) })],
  ])("#given an older page that %s #when the newest one decides nothing #then the history counts as unknown", async (_name, older) => {
    const { safety } = served(history(["question", 1], ["notice", 199]), (query) => (query.before === undefined ? undefined : older()))
    expect(await safety()).toBe("unknown")
  })

  test("#given a caller's own limit #when it decides nothing #then it stays one clipped read", async () => {
    const { requests, safety } = served(history(["question", 1], ["notice", 199]))
    expect(await safety({ directory: "/tmp", limit: 32 })).toBe("clipped")
    expect(requests).toEqual([{ limit: 32, before: undefined }])
  })
})
