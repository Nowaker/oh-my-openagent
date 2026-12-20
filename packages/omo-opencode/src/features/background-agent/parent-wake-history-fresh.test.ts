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
const sinceFloor = (messages: readonly ParentWakeSessionMessage[] | undefined, since: number) =>
  messages?.filter((item) => Number(item.info?.time?.created) >= since)

// Wake decisions settle or send a notice from what the parent holds now, so no read may reuse rows an earlier read returned.
describe("parent wake history reads", () => {
  test("#given a complete history read #when a turn is appended #then the next read includes the new turn", async () => {
    const fixture = parent(ROWS)
    const input = { sessionID: `ses_${randomUUID()}`, directory: "/tmp", scanOlder: true, since: BASE + 1_000_000 }
    const first = await readParentWakeSessionMessages(fixture.client, input)
    expect(first?.complete).toBe(true)

    const appended = [row(ROWS), row(ROWS + 1, "the reply")]
    fixture.history.push(...appended)
    const second = await readParentWakeSessionMessages(fixture.client, input)

    expect(second?.complete).toBe(true)
    expect(ids(sinceFloor(second?.messages, input.since))).toEqual(ids([...sinceFloor(first?.messages, input.since) ?? [], ...appended]))
    expect(second?.messages.at(-1)?.parts?.[0]?.text).toBe("the reply")
    expect(sinceFloor(second?.messages, input.since)).toEqual(sinceFloor(fixture.history, input.since))
  })

  test("#given an older running tool #when it completes #then the next read returns its completed state", async () => {
    const fixture = parent(ROWS)
    const input = { sessionID: `ses_${randomUUID()}`, directory: "/tmp", scanOlder: true, since: BASE + 1_000_000 }
    const index = ROWS - 701
    const finished = row(index)
    fixture.history[index] = { ...finished, info: { ...finished.info, time: { created: BASE + index * 1_000 } },
      parts: [{ id: "prt_tool", type: "tool", state: { status: "running" } }] }
    const first = await readParentWakeSessionMessages(fixture.client, input)
    const toolStatus = (messages: readonly ParentWakeSessionMessage[] | undefined) =>
      messages?.find((item) => item.info?.id === finished.info?.id)?.parts?.[0]?.state?.status
    expect(toolStatus(first?.messages)).toBe("running")

    fixture.history[index] = { ...finished, parts: [{ id: "prt_tool", type: "tool", state: { status: "completed" } }] }
    const second = await readParentWakeSessionMessages(fixture.client, input)

    expect(toolStatus(second?.messages)).toBe("completed")
    expect(second).toEqual(await readParentWakeSessionMessages({ session: fixture.client.session }, input))
  })

  test("#given a complete read to a later floor #when the floor moves earlier #then all history to the earlier floor is returned", async () => {
    const fixture = parent(ROWS)
    const input = { sessionID: `ses_${randomUUID()}`, directory: "/tmp", scanOlder: true }
    const later = await readParentWakeSessionMessages(fixture.client, { ...input, since: BASE + 2_400_000 })
    expect(later?.complete).toBe(true)
    const earlierFloor = BASE + 500_000
    expect(ids(later?.messages)).not.toContain(row(500).info?.id)

    const earlier = await readParentWakeSessionMessages(fixture.client, { ...input, since: earlierFloor })

    expect(earlier?.complete).toBe(true)
    expect(sinceFloor(earlier?.messages, earlierFloor)).toEqual(fixture.history.slice(500))
  })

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
