import { expect, test } from "bun:test"
import {
  findNearestMessageWithFieldsFromSDK,
  type SDKMessage,
} from "./sdk-message-lookup"
import { SESSION_MESSAGE_PAGE_SIZE } from "../../shared/recent-session-messages"

type MessagesInput = { readonly path: { readonly id: string }; readonly query?: { readonly limit?: number; readonly before?: string } }

function message(index: number, info: SDKMessage["info"]): SDKMessage {
  const id = `msg_${String(index).padStart(6, "0")}`
  return { id, info: { ...info, id, time: { created: index } }, parts: [] }
}

function fakeClient(history: readonly SDKMessage[], advertisesCursor = true) {
  const calls: MessagesInput[] = []
  return {
    calls,
    client: {
      session: {
        messages: async (input: MessagesInput) => {
          calls.push(input)
          const limit = input.query?.limit
          if (input.query?.before?.startsWith("msg_")) return { error: { status: 400 } }
          const end = input.query?.before ? Number(input.query.before.substring(7)) : history.length
          const start = Math.max(0, end - (limit ?? end))
          return { data: history.slice(start, end), response: { headers: new Headers(
            advertisesCursor && start > 0 ? { "x-next-cursor": `cursor-${start}` } : {},
          ) } }
        },
      },
    },
  }
}

const complete = (agent: string) => ({ agent, model: { providerID: "anthropic", modelID: "claude-opus-5-5" } })

test("answers from the newest window without fetching the whole session", async () => {
  // given
  const history = Array.from({ length: 500 }, (_, index) =>
    message(index, complete(index === 499 ? "atlas" : "sisyphus")),
  )
  const { calls, client } = fakeClient(history)

  // when
  const result = await findNearestMessageWithFieldsFromSDK(client, "ses_long")

  // then
  expect(result?.agent).toBe("atlas")
  expect(calls).toEqual([{ path: { id: "ses_long" }, query: { limit: SESSION_MESSAGE_PAGE_SIZE } }])
})

test("pages backward when the newest window has no agent-and-model message", async () => {
  // given
  const history = [
    message(0, complete("atlas")),
    ...Array.from({ length: SESSION_MESSAGE_PAGE_SIZE }, (_, index) => message(index + 1, {})),
  ]
  const { calls, client } = fakeClient(history)

  // when
  const result = await findNearestMessageWithFieldsFromSDK(client, "ses_sparse")

  // then
  expect(result?.agent).toBe("atlas")
  expect(calls.map((call) => call.query)).toEqual([
    { limit: SESSION_MESSAGE_PAGE_SIZE }, { limit: SESSION_MESSAGE_PAGE_SIZE, before: "cursor-1" },
  ])
})

test("keeps preferring an older complete message over a newer partial one", async () => {
  // given
  const history = [
    message(0, complete("atlas")),
    ...Array.from({ length: SESSION_MESSAGE_PAGE_SIZE }, (_, index) => message(index + 1, { agent: "partial" })),
  ]
  const { client, calls } = fakeClient(history, false)

  // when
  const result = await findNearestMessageWithFieldsFromSDK(client, "ses_partial")

  // then
  expect(result?.agent).toBe("atlas")
  expect(calls.map(({ query }) => query)).toEqual([{ limit: SESSION_MESSAGE_PAGE_SIZE }, undefined])
})
