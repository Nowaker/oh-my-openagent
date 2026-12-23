import { describe, expect, test } from "bun:test"

import {
  createBackgroundCompactionEventFilter,
  hideBackgroundCompactions,
  isBackgroundCompacted,
} from "./background-compaction"

const sessionID = "ses_background"
const prompt = { info: { id: "msg_1", role: "user" }, parts: [{ type: "text", text: "go" }] }
const marker = {
  info: { id: "msg_2", role: "user" },
  parts: [{ type: "compaction", auto: true, background: { messageID: "msg_1", messageCreatedAt: 1 } }],
}
const summary = {
  info: { id: "msg_3", role: "assistant", parentID: "msg_2", agent: "compaction", summary: true },
  parts: [{ type: "text", text: "Summary", metadata: { opencode: { backgroundCompaction: "cmp_1" } } }],
}
const ordinary = { info: { id: "msg_4", role: "user" }, parts: [{ type: "compaction", auto: true }] }

describe("hideBackgroundCompactions", () => {
  test("messages() leaves out both messages, each on its own, and keeps an ordinary compaction", async () => {
    let page: unknown[] = []
    const client = {
      session: {
        calls: 0,
        async messages(options: unknown) {
          this.calls += 1
          return { data: page, options }
        },
      },
    }
    const hidden = hideBackgroundCompactions(client)

    page = [prompt, marker, summary, ordinary]
    expect(await hidden.session.messages("a")).toEqual({ data: [prompt, ordinary], options: "a" })
    page = [summary, ordinary]
    expect(await hidden.session.messages("b")).toEqual({ data: [ordinary], options: "b" })
    page = [prompt, ordinary]
    expect((await hidden.session.messages("c")).data).toBe(page)
    expect(client.session.calls).toBe(3)
    expect(hidden.session).toBe(hidden.session)
  })
})

type Row = { readonly info: { readonly id: string }; readonly parts: readonly unknown[] }
type PageQuery = { readonly limit?: number; readonly before?: string }

const plain = (id: string): Row => ({ info: { id }, parts: [{ type: "text", text: id }] })
const pair = (id: string): Row[] => [
  { ...marker, info: { ...marker.info, id: `${id}_marker` } },
  { ...summary, info: { ...summary.info, id: `${id}_summary` } },
]
const idsOf = (rows: readonly Row[] | undefined) => (rows ?? []).map((row) => row.info.id)

/** Pages like OpenCode: the newest `limit` rows before the cursor, oldest first, and a cursor while older ones remain. */
function engine(history: readonly Row[], failFrom = Infinity) {
  const asked: PageQuery[] = []
  const client = hideBackgroundCompactions({
    session: {
      async messages(options: { path: { id: string }; query?: PageQuery }) {
        const query = options.query ?? {}
        asked.push(query)
        if (asked.length >= failFrom) return { data: undefined, error: { name: "Failed" }, response: new Response() }
        const end =
          query.before === undefined ? history.length : history.findIndex((row) => row.info.id === query.before)
        const start = query.limit === undefined ? 0 : Math.max(0, end - query.limit)
        const headers = start > 0 ? { "x-next-cursor": history[start]?.info.id ?? "" } : undefined
        return { data: history.slice(start, end), error: undefined, response: new Response(null, { headers }) }
      },
    },
  })
  const read = async (query?: PageQuery) => {
    const { data, error, response } = await client.session.messages({
      path: { id: sessionID },
      ...(query && { query }),
    })
    return { ids: idsOf(data), error, cursor: response.headers.get("x-next-cursor") }
  }
  return { asked, read }
}

describe("a limited page that held a background compaction", () => {
  const [a, b, c, d] = ["a", "b", "c", "d"].map(plain) as [Row, Row, Row, Row]

  test.each([
    { name: "limit 1, the pair newest", history: [a, b, ...pair("p")], limit: 1, ids: ["b"], cursor: "b" },
    {
      name: "the pair inside the page",
      history: [a, b, ...pair("p"), c],
      limit: 3,
      ids: ["a", "b", "c"],
      cursor: null,
    },
    {
      name: "the pair across the page edge",
      history: [a, b, ...pair("p"), c, d],
      limit: 3,
      ids: ["b", "c", "d"],
      cursor: "b",
    },
    { name: "two pairs", history: [a, b, ...pair("p"), c, ...pair("q")], limit: 2, ids: ["b", "c"], cursor: "b" },
    { name: "fewer messages than the limit", history: [a, ...pair("p"), b], limit: 3, ids: ["a", "b"], cursor: null },
  ])("is filled up again: $name", async ({ history, limit, ids, cursor }) => {
    expect(await engine(history).read({ limit })).toEqual({ ids, error: undefined, cursor })
  })

  test.each([1, 2, 3, 4, 20])("pages of %d give every other message once", async (limit) => {
    const { read } = engine([a, ...pair("p"), b, c, ...pair("q"), ...pair("r"), d])
    const seen: string[] = []
    let before: string | undefined
    do {
      const page = await read({ limit, ...(before && { before }) })
      expect(page.ids.length === limit || page.cursor === null).toBe(true)
      seen.unshift(...page.ids)
      before = page.cursor ?? undefined
    } while (before)
    expect(seen).toEqual(["a", "b", "c", "d"])
  })

  test("leaves out a marker that lost its background field, which only its summary names", async () => {
    // An OpenCode without the field in its schema drops it from replies without a next-page cursor.
    const [named, answer] = pair("p") as [Row, Row]
    const bare = { ...named, parts: [{ type: "compaction", auto: true }] }
    const history = [a, b, bare, { ...answer, info: { ...answer.info, parentID: bare.info.id } }, c]
    expect((await engine(history).read()).ids).toEqual(["a", "b", "c"])
    // The page edge falls between the two: the summary is read first, the marker with the refill.
    const edge = engine(history)
    expect(await edge.read({ limit: 2 })).toEqual({ ids: ["b", "c"], error: undefined, cursor: "b" })
    expect(edge.asked).toHaveLength(3)
  })

  test("keeps an ordinary prompt that a summary names, also when it comes with the refill", async () => {
    const [, answer] = pair("p") as [Row, Row]
    const history = [a, b, { ...answer, info: { ...answer.info, parentID: b.info.id } }, c]
    expect((await engine(history).read()).ids).toEqual(["a", "b", "c"])
    expect((await engine(history).read({ limit: 2 })).ids).toEqual(["b", "c"])
  })

  test("costs no request when nothing was left out, or without a limit", async () => {
    const without = engine([a, ...pair("p"), b, c])
    expect((await without.read({ limit: 2 })).ids).toEqual(["b", "c"])
    expect(without.asked).toEqual([{ limit: 2 }])
    const whole = engine([a, ...pair("p"), b])
    expect((await whole.read()).ids).toEqual(["a", "b"])
    expect(whole.asked).toHaveLength(1)
  })

  test("is a failed read when the rest of it cannot be read", async () => {
    const { read } = engine([a, b, ...pair("p")], 2)
    expect(await read({ limit: 2 })).toMatchObject({ ids: [], error: { name: "Failed" } })
  })
})

describe("createBackgroundCompactionEventFilter", () => {
  const ready = {
    type: "session.compaction.background.updated",
    properties: { sessionID, compaction: { id: "cmp_1", state: "ready", markerID: "msg_2", summaryID: "msg_3" } },
  }

  test("drops the events of the two announced messages and of no other", () => {
    const filter = createBackgroundCompactionEventFilter()
    const updated = (info: object) => ({ type: "message.updated", properties: { sessionID, info } })
    const part = (messageID: string) => ({
      type: "message.part.updated",
      properties: { sessionID, part: { messageID, type: "text" } },
    })
    const person = updated(prompt.info)

    expect(filter(updated(marker.info))).toBeDefined()
    expect(filter(ready)).toBe(ready)
    expect(filter(updated(marker.info))).toBeUndefined()
    expect(filter(part("msg_2"))).toBeUndefined()
    expect(filter(updated(summary.info))).toBeUndefined()
    expect(filter(part("msg_3"))).toBeUndefined()
    expect(filter(person)).toBe(person)
    expect(filter(part("msg_1"))).toBeDefined()
  })

  test("keeps an earlier pair after a second compaction, until the session is deleted", () => {
    const filter = createBackgroundCompactionEventFilter()
    const late = { type: "message.updated", properties: { sessionID, info: marker.info } }
    filter(ready)
    filter({
      ...ready,
      properties: { sessionID, compaction: { id: "cmp_2", state: "ready", markerID: "msg_8", summaryID: "msg_9" } },
    })
    expect(filter(late)).toBeUndefined()
    filter({ type: "session.deleted", properties: { info: { id: sessionID } } })
    expect(filter(late)).toBe(late)
  })

  test("marks the session.compacted of an applied one, and only that one", () => {
    const filter = createBackgroundCompactionEventFilter()
    const compacted = { type: "session.compacted", properties: { sessionID } }
    const ended = (outcome: string) => ({
      type: "session.compaction.background.ended",
      properties: { sessionID, id: "cmp_1", outcome },
    })

    filter(ended("superseded"))
    expect(isBackgroundCompacted(filter(compacted) ?? compacted)).toBe(false)
    filter(ended("applied"))
    expect(isBackgroundCompacted(filter(compacted) ?? compacted)).toBe(true)
    expect(isBackgroundCompacted(filter(compacted) ?? compacted)).toBe(false)
  })
})
