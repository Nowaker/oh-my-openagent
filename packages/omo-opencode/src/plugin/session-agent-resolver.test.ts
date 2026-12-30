import { describe, expect, test } from "bun:test"
import { resolveSessionAgent } from "./session-agent-resolver"

describe("resolveSessionAgent", () => {
  test("returns agent from first message with agent field", async () => {
    //#given
    const client = {
      session: {
        messages: async () => ({
          data: [
            { info: { role: "user" } },
            { info: { role: "assistant", agent: "explore" } },
            { info: { role: "assistant", agent: "oracle" } },
          ],
        }),
      },
    }

    //#when
    const agent = await resolveSessionAgent(client, "ses_test")

    //#then
    expect(agent).toBe("explore")
  })

  test("skips messages without agent field", async () => {
    //#given
    const client = {
      session: {
        messages: async () => ({
          data: [
            { info: { role: "user" } },
            { info: { role: "system" } },
            { info: { role: "assistant", agent: "plan" } },
          ],
        }),
      },
    }

    //#when
    const agent = await resolveSessionAgent(client, "ses_test")

    //#then
    expect(agent).toBe("plan")
  })

  test("reads only enough oldest pages to find the original agent after an agentless prefix", async () => {
    const rows = Array.from({ length: 1_000 }, (_, index) => ({
      info: { id: `msg_${index}`, agent: index === 55 ? "explore" : index === 999 ? "oracle" : undefined },
    }))
    const requests: Array<{ limit?: number; order?: string; after?: string } | undefined> = []
    const messages = async ({ query }: { query?: NonNullable<(typeof requests)[number]> }) => {
      requests.push(query)
      if (!query?.limit) return { data: rows }
      const start = query.after === "cursor-50" ? 50 : 0
      const end = start + query.limit
      return { data: rows.slice(start, end), response: { headers: new Headers({
        "x-next-cursor": `cursor-${end}`, link: `<http://localhost/messages?after=cursor-${end}>; rel="next"`,
      }) } }
    }

    expect(await resolveSessionAgent({ session: { messages } }, "ses_test")).toBe("explore")
    expect(requests).toEqual([{ limit: 50, order: "asc" }, { limit: 50, after: "cursor-50" }])
  })

  test("falls back for an older server that honors limit but ignores order", async () => {
    const rows = [{ info: { agent: "plan" } }, ...Array.from({ length: 60 }, () => ({ info: { agent: "build" } }))]
    const requests: Array<{ limit?: number; order?: string } | undefined> = []
    const messages = async ({ query }: { query?: NonNullable<(typeof requests)[number]> }) => {
      requests.push(query)
      return {
        data: query?.limit ? rows.slice(-query.limit) : rows,
        response: { headers: new Headers({ "x-next-cursor": "older", link: '<http://localhost/messages?before=older>; rel="next"' }) },
      }
    }
    expect(await resolveSessionAgent({ session: { messages } }, "ses_test")).toBe("plan")
    expect(requests).toEqual([{ limit: 50, order: "asc" }, undefined])
  })

  test("returns undefined when no messages have agent", async () => {
    //#given
    const client = {
      session: {
        messages: async () => ({
          data: [{ info: { role: "user" } }, { info: { role: "assistant" } }],
        }),
      },
    }

    //#when
    const agent = await resolveSessionAgent(client, "ses_test")

    //#then
    expect(agent).toBeUndefined()
  })

  test("returns undefined when session has no messages", async () => {
    //#given
    const client = {
      session: {
        messages: async () => ({ data: [] }),
      },
    }

    //#when
    const agent = await resolveSessionAgent(client, "ses_test")

    //#then
    expect(agent).toBeUndefined()
  })

  test("returns undefined when API call fails", async () => {
    //#given
    const client = {
      session: {
        messages: async () => {
          throw new Error("API error")
        },
      },
    }

    //#when
    const agent = await resolveSessionAgent(client, "ses_test")

    //#then
    expect(agent).toBeUndefined()
  })
})
