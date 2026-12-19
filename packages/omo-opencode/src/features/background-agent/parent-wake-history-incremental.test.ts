/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { readParentWakeSessionMessages } from "./parent-wake-session-inspector"
import type { ParentWakeSessionMessage } from "./parent-wake-session-message"

const ROWS = 15_000
const BASE = 1_700_000_000_000

/** A long parent paged newest first the way OpenCode serves `GET /session/:id/message`, counting the rows it returns. */
function parent(rows: number) {
  const history: ParentWakeSessionMessage[] = Array.from({ length: rows }, (_, index) => row(index))
  const served = { requests: 0, rows: 0 }
  const client = { session: { messages: async ({ query }: { query: { limit?: number; before?: string } }) => {
    const limit = query.limit ?? 512
    const end = query.before === undefined ? history.length : history.findIndex((item) => item.info?.id === query.before)
    const start = Math.max(0, end - limit)
    served.requests++
    served.rows += end - start
    const headers = new Headers(start > 0 ? { "x-next-cursor": history[start]?.info?.id ?? "" } : {})
    return { data: history.slice(start, end), response: { headers } }
  } } }
  return { history, served, client }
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

describe("repeated parent wake history reads", () => {
  test("#given a parent read back 4,000 rows #when it is read again #then only the newest 50 rows are requested and new rows appear", async () => {
    const fixture = parent(ROWS)
    const input = { sessionID: `ses_${randomUUID()}`, directory: "/tmp", scanOlder: true, since: BASE + (ROWS - 4_000) * 1_000 }
    const first = await readParentWakeSessionMessages(fixture.client, input)
    expect(first?.complete).toBe(true)
    expect(fixture.served.requests).toBe(8)

    fixture.history.push(row(ROWS), row(ROWS + 1, "the reply"))
    fixture.served.requests = 0
    fixture.served.rows = 0
    const second = await readParentWakeSessionMessages(fixture.client, input)

    expect(fixture.served).toEqual({ requests: 1, rows: 50 })
    expect(second?.complete).toBe(true)
    expect(ids(second?.messages)).toEqual(ids([...(first?.messages ?? []), row(ROWS), row(ROWS + 1)]))
    expect(second?.messages.at(-1)?.parts?.[0]?.text).toBe("the reply")
    // Rows past the floor differ only by where each read's pages ended; from the floor on they must match a full read.
    const full = await readParentWakeSessionMessages({ session: fixture.client.session }, input)
    expect(sinceFloor(second?.messages, input.since)).toEqual(sinceFloor(full?.messages, input.since))
  })

  test("#given an unfinished turn older than the newest rows #when it is read again #then its row is read again, not reused", async () => {
    const fixture = parent(ROWS)
    const input = { sessionID: `ses_${randomUUID()}`, directory: "/tmp", scanOlder: true, since: BASE + (ROWS - 2_000) * 1_000 }
    const running = ROWS - 301
    const finished = row(running)
    fixture.history[running] = { ...finished, info: { ...finished.info, time: { created: BASE + running * 1_000 } },
      parts: [{ id: "prt_tool", type: "tool", state: { status: "running" } }] }
    await readParentWakeSessionMessages(fixture.client, input)

    fixture.history[running] = { ...finished, parts: [{ id: "prt_tool", type: "tool", state: { status: "completed" } }] }
    fixture.served.rows = 0
    const second = await readParentWakeSessionMessages(fixture.client, input)

    expect(fixture.served.rows).toBe(50 + 512)
    expect(second?.messages.find((item) => item.info?.id === finished.info?.id)?.parts?.[0]?.state?.status).toBe("completed")
    // A client object it has not seen reads the history in full: the reused snapshot must equal that read.
    expect(second).toEqual(await readParentWakeSessionMessages({ session: fixture.client.session }, input))
  })

  test("#given rows removed from the end #when it is read again #then the removed rows are gone", async () => {
    const fixture = parent(ROWS)
    const input = { sessionID: `ses_${randomUUID()}`, directory: "/tmp", scanOlder: true }
    const first = await readParentWakeSessionMessages(fixture.client, input)
    expect(first?.messages).toHaveLength(ROWS)

    fixture.history.splice(ROWS - 100)
    const second = await readParentWakeSessionMessages(fixture.client, input)

    expect(ids(second?.messages)).toEqual(ids(fixture.history))
  })

  test("#given a snapshot complete back to a later floor #when an older floor is asked for #then the history is read in full", async () => {
    const fixture = parent(ROWS)
    const sessionID = `ses_${randomUUID()}`
    await readParentWakeSessionMessages(fixture.client, { sessionID, directory: "/tmp", scanOlder: true, since: BASE + (ROWS - 600) * 1_000 })
    fixture.served.requests = 0
    const older = await readParentWakeSessionMessages(fixture.client,
      { sessionID, directory: "/tmp", scanOlder: true, since: BASE + (ROWS - 3_000) * 1_000 })

    expect(fixture.served.requests).toBe(6)
    expect(older?.complete).toBe(true)
  })
})
