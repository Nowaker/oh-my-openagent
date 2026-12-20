/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { readParentWakeSessionMessages } from "./parent-wake-session-inspector"
import type { ParentWakeSessionMessage } from "./parent-wake-session-message"

const ROWS = 3_000
const BASE = 1_700_000_000_000

/** A parent paged newest first the way OpenCode serves `GET /session/:id/message`, counting the rows it returns. */
function parent(rows: number) {
  const history: ParentWakeSessionMessage[] = Array.from({ length: rows }, (_, index) => row(index))
  const served = { requests: 0, rows: 0 }
  const agents: (string | undefined)[] = []
  const client = { session: { messages: async ({ query, headers: sent }: {
    query: { limit?: number; before?: string }; headers?: Record<string, string> }) => {
    const limit = query.limit ?? 512
    const end = query.before === undefined ? history.length : history.findIndex((item) => item.info?.id === query.before)
    const start = Math.max(0, end - limit)
    served.requests++
    served.rows += end - start
    agents.push(sent?.["User-Agent"])
    const headers = new Headers(start > 0 ? { "x-next-cursor": history[start]?.info?.id ?? "" } : {})
    return { data: history.slice(start, end), response: { headers } }
  } } }
  return { history, served, agents, client }
}

function row(index: number, text = "done"): ParentWakeSessionMessage {
  const id = `msg_${String(index).padStart(6, "0")}`
  const created = BASE + index * 1_000
  return index % 2 === 0
    ? { info: { id, role: "user", time: { created } }, parts: [{ id: `prt_${index}`, type: "text", text: "go on" }] }
    : { info: { id, role: "assistant", parentID: `msg_${String(index - 1).padStart(6, "0")}`, finish: "stop",
      time: { created, completed: created + 500 } }, parts: [{ id: `prt_${index}`, type: "text", text }] }
}

const ids = (messages: readonly ParentWakeSessionMessage[] | undefined) => messages?.map((item) => item.info?.id)

// Wake decisions settle or send a notice from what the parent holds now, so no read may reuse rows an earlier read returned.
describe("parent wake history reads", () => {
  test("#given a finished row older than the newest page #when it changes and the parent is read again #then the read returns the change", async () => {
    const fixture = parent(ROWS)
    const input = { sessionID: `ses_${randomUUID()}`, directory: "/tmp", scanOlder: true, since: BASE + (ROWS - 2_000) * 1_000 }
    const first = await readParentWakeSessionMessages(fixture.client, input)
    const edited = ROWS - 1_001
    fixture.history[edited] = row(edited, "edited after the first read")
    fixture.served.rows = 0

    const second = await readParentWakeSessionMessages(fixture.client, input)

    expect(fixture.served.rows).toBe((first?.messages.length ?? 0))
    expect(second?.messages.find((item) => item.info?.id === fixture.history[edited]?.info?.id)?.parts?.[0]?.text)
      .toBe("edited after the first read")
  })

  test("#given a finished row older than the newest page #when it is removed #then a read through a new client object no longer returns it", async () => {
    const fixture = parent(ROWS)
    const input = { sessionID: `ses_${randomUUID()}`, directory: "/tmp", scanOlder: true }
    await readParentWakeSessionMessages(fixture.client, input)
    const [removed] = fixture.history.splice(ROWS - 1_001, 1)

    const second = await readParentWakeSessionMessages({ session: { messages: fixture.client.session.messages } }, input)

    expect(ids(second?.messages)).toEqual(ids(fixture.history))
    expect(ids(second?.messages)).not.toContain(removed?.info?.id)
  })

  test("#given any parent history read #when it requests a page #then the request names OmO as its user agent", async () => {
    const fixture = parent(2_000)
    const input = { sessionID: `ses_${randomUUID()}`, directory: "/tmp", scanOlder: true }
    await readParentWakeSessionMessages(fixture.client, input)
    await readParentWakeSessionMessages(fixture.client, input)

    expect(fixture.agents.length).toBeGreaterThan(1)
    expect(new Set(fixture.agents)).toEqual(new Set(["oh-my-openagent"]))
  })
})
