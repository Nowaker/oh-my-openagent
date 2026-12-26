import { normalizeSDKResponse } from "./normalize-sdk-response"

const PAGE_SIZE = 50

type SessionMessagesClient = {
  session: {
    messages: (input: {
      path: { id: string }
      query: { directory?: string; limit: number; before?: string }
    }) => Promise<unknown>
  }
}

/**
 * A session's newest messages, oldest first: reads back page by page until
 * `enough` accepts them or the history ends. A whole long session is tens of
 * MB, too much to load for a question its last few messages answer.
 *
 * `enough` must accept only once no older message could change the answer.
 * A later page that fails, repeats or has no messages throws, because the part
 * already read is not an answer. A server that ignores `limit` sends everything.
 */
export async function readRecentSessionMessages<TMessage extends { info?: { id?: string } }>(
  client: SessionMessagesClient,
  input: { sessionID: string; directory?: string },
  enough: (messages: TMessage[]) => boolean,
): Promise<TMessage[]> {
  let messages: TMessage[] = []
  let before: string | undefined
  while (true) {
    const response = await client.session.messages({
      path: { id: input.sessionID },
      query: {
        ...(input.directory !== undefined && { directory: input.directory }),
        limit: PAGE_SIZE,
        ...(before !== undefined && { before }),
      },
    })
    if (before !== undefined && !isPage(response)) {
      throw new Error(`Reading messages before ${before} failed`, { cause: response })
    }
    const page = normalizeSDKResponse(response, [] as TMessage[])
    // A server that ignores `before` would answer with the page just read, which looks like the start of the history.
    if (before !== undefined && page.some(({ info }) => info?.id === before)) {
      throw new Error(`Reading messages before ${before} returned the same page again`)
    }
    messages = [...page, ...messages]
    if (page.length !== PAGE_SIZE || enough(messages)) return messages
    before = page[0]?.info?.id
    if (before === undefined) throw new Error("Reading older messages failed: the oldest one read has no ID")
  }
}

export function includesAssistantMessage(messages: readonly { info?: { role?: string } }[]): boolean {
  return messages.some((message) => message.info?.role === "assistant")
}

function isPage(response: unknown): boolean {
  if (Array.isArray(response)) return true
  return typeof response === "object" && response !== null && !("error" in response && response.error != null) &&
    "data" in response && Array.isArray(response.data)
}
