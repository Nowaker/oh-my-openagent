import { describe, expect, mock, test } from "bun:test"
import type { PluginInput } from "@opencode-ai/plugin"
import { resolveRecentPromptContextForSession } from "./recent-model-resolver"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"

describe("resolveRecentPromptContextForSession", () => {
  test.each([true, false])("finds the newest model and its tools with or without a server cursor (%s)", async (hasCursor) => {
    const rows = Array.from({ length: 600 }, (_, index) => ({ info: {
      id: `msg_${index}`, time: { created: index },
      ...(index === 540 && { providerID: "openai", modelID: "gpt-5", tools: { bash: false } }),
    } }))
    const messages = mock(async ({ query }: { query?: { limit?: number; before?: string } }) => {
      if (query?.before && query.before !== "older") return { error: { status: 400 } }
      const end = query?.before ? 550 : rows.length
      return { data: rows.slice(Math.max(0, end - (query?.limit ?? rows.length)), end), response: { headers: new Headers(
        hasCursor ? { "x-next-cursor": query?.before ? "older-still" : "older" } : {},
      ) } }
    })
    const ctx = unsafeTestValue<PluginInput>({ client: { session: { messages } } })
    expect(await resolveRecentPromptContextForSession(ctx, "ses_123"))
      .toEqual({ model: { providerID: "openai", modelID: "gpt-5" }, tools: { bash: false } })
    expect(messages.mock.calls.map(([input]) => input.query)).toEqual([{ limit: 50 }, hasCursor ? { limit: 50, before: "older" } : undefined])
  })

  test("does not rescan SQLite history when the first scan proves there is no model", async () => {
    const messages = mock(async () => ({ data: [{ info: { agent: "plan", tools: { bash: false } } }] }))
    const ctx = unsafeTestValue<PluginInput>({ client: { session: { messages } } })
    const result = await resolveRecentPromptContextForSession(ctx, "ses_123", {
      isSqliteBackend: () => true,
      getMessageDir: () => null,
      findNearestMessageWithFields: () => null,
      findNearestMessageWithFieldsFromSDK: async () => { throw new Error("unexpected second scan") },
    })
    expect(result).toEqual({ tools: { bash: false } })
    expect(messages).toHaveBeenCalledTimes(1)
  })

  test("uses message time.created rather than SDK array order for recent prompt context", async () => {
    // given
    const ctx = unsafeTestValue<PluginInput>({
      client: {
        session: {
          messages: mock(async () => ({
            data: [
              {
                id: "msg_newer_in_array",
                info: {
                  providerID: "anthropic",
                  modelID: "claude-sonnet-4-6",
                  tools: { read: true },
                  time: { created: 10 },
                },
              },
              {
                id: "msg_older_in_array",
                info: {
                  providerID: "openai",
                  modelID: "gpt-5.4",
                  tools: { edit: true },
                  time: { created: 100 },
                },
              },
            ],
          })),
        },
      },
    })

    // when
    const result = await resolveRecentPromptContextForSession(ctx, "ses_123")

    // then
    expect(result.model).toEqual({ providerID: "openai", modelID: "gpt-5.4" })
    expect(result.tools).toEqual({ edit: true })
  })

  test("#given a flat assistant message with a variant #when resolving recent prompt context #then the model keeps the variant", async () => {
    // given
    const ctx = unsafeTestValue<PluginInput>({
      client: {
        session: {
          messages: mock(async () => ({
            data: [
              {
                id: "m2",
                info: {
                  providerID: "openai",
                  modelID: "gpt-5.5",
                  variant: "max",
                  time: { created: 2 },
                },
              },
            ],
          })),
        },
      },
    })

    // when
    const result = await resolveRecentPromptContextForSession(ctx, "ses_atlas_flat")

    // then
    expect(result.model).toEqual({ providerID: "openai", modelID: "gpt-5.5", variant: "max" })
  })
})
