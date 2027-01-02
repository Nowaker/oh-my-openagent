import { afterEach, describe, expect, it } from "bun:test"
import { createOpencodeClient } from "@opencode-ai/sdk"

import { _resetForTesting } from "../../features/claude-code-session-state"
import { clearSessionModel, setSessionModel } from "../../shared/session-model-state"
import { clearSessionTools } from "../../shared/session-tools-store"
import { resolveLatestSessionPromptConfig, resolveSessionPromptConfig } from "./session-prompt-config-resolver"

type SessionMessage = {
  info?: {
    agent?: string
    model?: {
      providerID?: string
      modelID?: string
      variant?: string
    }
    providerID?: string
    modelID?: string
    variant?: string
    tools?: Record<string, boolean | "allow" | "deny" | "ask">
  }
}

function createMockContext(messages: SessionMessage[]) {
  return {
    client: {
      session: {
        messages: async () => ({ data: messages }),
      },
    },
    directory: "/tmp/test",
  }
}

describe("session prompt config resolver", () => {
  const sessionID = "ses_compaction_model_validation"

  afterEach(() => {
    _resetForTesting()
    clearSessionModel(sessionID)
    clearSessionTools()
  })

  it.each([false, true])("sends parts=false through the SDK and preserves a legacy override (engine omits parts: %s)", async (omitParts) => {
    const urls: URL[] = []
    const client = createOpencodeClient({
      baseUrl: "http://127.0.0.1:1234",
      fetch: async (request) => {
        const url = new URL(request.url)
        urls.push(url)
        const older = url.searchParams.has("before")
        const info = older ? { tools: { bash: false } } : { agent: "plan", providerID: "openai", modelID: "gpt-5" }
        return Response.json([{ info, parts: omitParts ? [] : [{ type: "text", text: "legacy payload" }] }], {
          headers: older ? {} : { "x-next-cursor": "older" },
        })
      },
    })

    expect(await resolveSessionPromptConfig({ client, directory: "/tmp/test" }, sessionID)).toEqual({
      agent: "plan", model: { providerID: "openai", modelID: "gpt-5" }, tools: { bash: false },
    })
    expect(urls.map((url) => [url.pathname, url.searchParams.get("parts"), url.searchParams.get("before")]))
      .toEqual([[`/session/${sessionID}/message`, "false", null], [`/session/${sessionID}/message`, "false", "older"]])
  })

  it("prefers the latest non-compaction model over poisoned session state", async () => {
    // given
    setSessionModel(sessionID, {
      providerID: "anthropic",
      modelID: "claude-opus-4-1",
    })
    const ctx = createMockContext([
      {
        info: {
          agent: "atlas",
          model: { providerID: "openai", modelID: "gpt-5" },
          tools: { bash: "allow" },
        },
      },
      {
        info: {
          agent: "compaction",
          model: { providerID: "anthropic", modelID: "claude-opus-4-1" },
        },
      },
    ])

    // when
    const promptConfig = await resolveSessionPromptConfig(ctx, sessionID)

    // then
    expect(promptConfig).toEqual({
      agent: "atlas",
      model: { providerID: "openai", modelID: "gpt-5" },
      tools: { bash: true },
    })
  })

  it("captures a flat model variant into the checkpoint model", async () => {
    // given: OpenCode assistant messages carry providerID/modelID/variant flat, not nested
    const ctx = createMockContext([
      {
        info: {
          agent: "sisyphus",
          providerID: "openai",
          modelID: "gpt-5",
          variant: "max",
          tools: { bash: true },
        },
      },
    ])

    // when
    const promptConfig = await resolveSessionPromptConfig(ctx, sessionID)

    // then
    expect(promptConfig).toEqual({
      agent: "sisyphus",
      model: { providerID: "openai", modelID: "gpt-5", variant: "max" },
      tools: { bash: true },
    })
  })

  it("pages only until the newest agent, model and tools are found", async () => {
    const requests: Array<{ limit?: number; before?: string } | undefined> = []
    let includeMetadata = true
    const rows = Array.from({ length: 800 }, (_, index) => ({
      info: {
        id: `msg_${index}`,
        ...(index === 793 && { agent: "sisyphus", providerID: "openai", modelID: "gpt-5" }),
        ...(index === 739 && { tools: { bash: true } }),
      },
    }))
    const ctx = {
      directory: "/tmp/test",
      client: { session: { messages: async ({ query }: { query?: { limit?: number; before?: string } }) => {
        requests.push(query)
        const end = query?.before ? rows.findIndex(({ info }) => info.id === query.before) : rows.length
        const page = rows.slice(Math.max(0, end - (query?.limit ?? rows.length)), end)
        const start = end - page.length
        return { data: includeMetadata ? page : page.map(({ info }) => ({ info: { id: info.id } })),
          response: { headers: new Headers(start ? { "x-next-cursor": `msg_${start}` } : { "x-total-count": String(rows.length) }) },
        }
      } } },
    }

    expect(await resolveSessionPromptConfig(ctx, sessionID)).toEqual({
      agent: "sisyphus", model: { providerID: "openai", modelID: "gpt-5" }, tools: { bash: true },
    })
    expect(requests).toEqual([{ limit: 50, parts: false }, { limit: 50, before: "msg_750", parts: false }])

    requests.length = 0
    includeMetadata = false
    setSessionModel(sessionID, { providerID: "openai", modelID: "cached" })
    expect(await resolveSessionPromptConfig(ctx, sessionID)).toEqual({
      agent: undefined, tools: undefined, model: { providerID: "openai", modelID: "cached" },
    })
    expect(requests.slice(10)).toEqual([{ limit: 200, before: "msg_300", parts: false }, { limit: 200, before: "msg_100", parts: false }])
  })

  it("keeps the newest route and finds a tool denial beyond row 500 after an anchor is deleted", async () => {
    const rows = Array.from({ length: 600 }, (_, index) => ({ info: {
      id: `msg_${index}`,
      ...(index === 599 && { agent: "plan", providerID: "openai", modelID: "gpt-5" }),
      ...(index === 99 && { tools: { bash: false } }),
    } }))
    const requests: Array<{ before?: string; limit?: number } | undefined> = []
    const messages = async ({ query }: { query?: NonNullable<(typeof requests)[number]> }) => {
      requests.push(query)
      if (!query?.limit) return { data: rows }
      if (query.before?.startsWith("msg_")) throw new Error("anchor was deleted")
      const end = query.before ? Number(query.before.substring(7)) : rows.length
      const start = Math.max(0, end - query.limit)
      const data = rows.slice(start, end)
      if (!query.before) rows.splice(start, 1, { info: { id: "deleted-anchor" } })
      return { data, response: { headers: new Headers(start === 0 ? {} : { "x-next-cursor": `cursor-${start}` }) } }
    }
    expect(await resolveSessionPromptConfig({ client: { session: { messages } }, directory: "/tmp/test" }, sessionID))
      .toEqual({ agent: "plan", model: { providerID: "openai", modelID: "gpt-5" }, tools: { bash: false } })
    expect(requests).toHaveLength(11)
    expect(requests[1]).toEqual({ before: "cursor-550", limit: 50, parts: false })
    expect(requests[10]).toEqual({ before: "cursor-100", limit: 200, parts: false })
  })

  it("tries the full read once and fails closed if a cursor repeats and the full read fails", async () => {
    let calls = 0
    const messages = async ({ query }: { query?: { limit?: number } }) => {
      calls++
      if (!query?.limit) return { error: "full history unavailable" }
      return { data: [{ info: { id: `msg_${calls}` } }], response: { headers: new Headers({
        "x-next-cursor": calls === 2 ? "cursor-b" : "cursor-a",
      }) } }
    }
    await expect(resolveSessionPromptConfig({ client: { session: { messages } }, directory: "/tmp/test" }, sessionID))
      .rejects.toThrow("repeated cursor")
    expect(calls).toBe(4)
  })

  it.each([false, true])("finds a denial on row 51 with a total and no cursor header (Link: %s)", async (hasLink) => {
    const rows = [{ info: { tools: { bash: false } } }, ...Array.from({ length: 50 }, () => ({
      info: { agent: "plan", providerID: "openai", modelID: "gpt-5" },
    }))]
    const requests: Array<{ before?: string; limit?: number } | undefined> = []
    const messages = async ({ query }: { query?: NonNullable<(typeof requests)[number]> }) => {
      requests.push(query)
      if (!query?.limit) return { data: rows }
      const headers = new Headers({ "x-total-count": "51" })
      if (query.before === "older") return { data: rows.slice(0, 1), response: { headers } }
      if (hasLink) headers.set("link", '<http://localhost/messages?before=older>; rel="next"')
      return { data: rows.slice(-50), response: { headers } }
    }
    expect(await resolveSessionPromptConfig({ client: { session: { messages } }, directory: "/tmp/test" }, sessionID))
      .toEqual({ agent: "plan", model: { providerID: "openai", modelID: "gpt-5" }, tools: { bash: false } })
    expect(requests).toEqual([{ limit: 50, parts: false }, hasLink ? { limit: 50, before: "older", parts: false } : { parts: false }])
  })

  it("omits a compaction model from the latest prompt config", async () => {
    // given
    const ctx = createMockContext([
      {
        info: {
          agent: "atlas",
          model: { providerID: "openai", modelID: "gpt-5" },
        },
      },
      {
        info: {
          agent: "compaction",
          model: { providerID: "anthropic", modelID: "claude-opus-4-1" },
        },
      },
    ])

    // when
    const promptConfig = await resolveLatestSessionPromptConfig(ctx, sessionID)

    // then
    expect(promptConfig).toEqual({ agent: "compaction" })
  })
})
