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
 * A failed later page throws, because the part already read is not an answer.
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
    if (before !== undefined && hasError(response)) {
      throw new Error(`Reading messages before ${before} failed`, { cause: response.error })
    }
    const page = normalizeSDKResponse(response, [] as TMessage[])
    messages = [...page, ...messages]
    if (page.length < PAGE_SIZE || enough(messages)) return messages
    const oldest = page[0]?.info?.id
    if (oldest === undefined || oldest === before) return messages
    before = oldest
  }
}

export function includesAssistantMessage(messages: readonly { info?: { role?: string } }[]): boolean {
  return messages.some((message) => message.info?.role === "assistant")
}

function hasError(response: unknown): response is { error: unknown } {
  return typeof response === "object" && response !== null && "error" in response && response.error != null
}
