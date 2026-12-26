import { isCompactionMessage } from "../../shared/compaction-marker"
import { log } from "../../shared/logger"
import { normalizeSDKResponse } from "../../shared/normalize-sdk-response"
import { readOldestSessionValue, scanSessionMessagePages } from "../../shared/recent-session-messages"
import type { StoredMessage, ToolPermission } from "./types"

export type OpencodeClient = {
  readonly session: {
    readonly messages: (input: {
      readonly path: { readonly id: string }
      readonly query?: { readonly limit?: number }
    }) => Promise<unknown>
  }
}

export interface SDKMessage {
  readonly id?: string
  readonly info?: {
    readonly id?: string
    readonly agent?: string
    readonly model?: {
      readonly providerID?: string
      readonly modelID?: string
      readonly variant?: string
    }
    readonly providerID?: string
    readonly modelID?: string
    readonly variant?: string
    readonly tools?: Record<string, ToolPermission>
    readonly time?: {
      readonly created?: number
    }
  }
  readonly parts?: readonly { readonly type?: string }[]
}

function convertSDKMessageToStoredMessage(msg: SDKMessage): StoredMessage | null {
  if (isCompactionMessage(msg)) {
    return null
  }

  const info = msg.info
  if (!info) return null

  const providerID = info.model?.providerID ?? info.providerID
  const modelID = info.model?.modelID ?? info.modelID
  const variant = info.model?.variant ?? info.variant

  if (!info.agent && !providerID && !modelID) {
    return null
  }

  return {
    agent: info.agent,
    model: providerID && modelID ? { providerID, modelID, ...(variant ? { variant } : {}) } : undefined,
    tools: info.tools,
  }
}

/**
 * How many of the newest messages `findNearestMessageWithFieldsFromSDK` reads
 * before it falls back to the whole session. Every assistant turn carries an
 * agent and a model, so the answer is almost always in the last few messages,
 * while a long-lived session's full history runs to tens of MB: 83 MB and
 * 3-10 s per fetch was measured on a 6,600-message coordinator session, paid
 * twice per tool call by Atlas's orchestrator check.
 */
export const NEAREST_MESSAGE_RECENT_WINDOW = 50

export async function fetchSDKMessages(
  client: OpencodeClient,
  sessionID: string,
  options: { readonly limit?: number } = {},
): Promise<SDKMessage[] | null> {
  try {
    const response = await client.session.messages(
      options.limit === undefined
        ? { path: { id: sessionID } }
        : { path: { id: sessionID }, query: { limit: options.limit } },
    )
    const emptyMessages: SDKMessage[] = []
    const normalized = normalizeSDKResponse(response, emptyMessages, { preferResponseOnMissingData: true })
    return Array.isArray(normalized) ? normalized : emptyMessages
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    log("[hook-message-injector] SDK message fetch failed", {
      sessionID,
      error: errorMessage,
    })
  }
  return null
}

function newestFirst(messages: readonly SDKMessage[]) {
  return messages
    .map((message) => ({
      stored: convertSDKMessageToStoredMessage(message),
      createdAt: message.info?.time?.created ?? Number.NEGATIVE_INFINITY,
      id: typeof message.id === "string" ? message.id : "",
    }))
    .sort((left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id))
}

function findNewestCompleteMessage(sortedMessages: ReturnType<typeof newestFirst>) {
  return sortedMessages.find(({ stored }) => stored?.agent && stored.model?.providerID && stored.model?.modelID)
}

export function findNearestMessageWithFieldsFromMessages(messages: readonly SDKMessage[]): StoredMessage | null {
  const sortedMessages = newestFirst(messages)

  const complete = findNewestCompleteMessage(sortedMessages)?.stored
  if (complete) {
    return complete
  }

  for (const message of sortedMessages) {
    const stored = message.stored
    if (stored?.agent || (stored?.model?.providerID && stored?.model?.modelID)) {
      return stored
    }
  }

  return null
}

export async function readNearestSDKContext(client: OpencodeClient, sessionID: string, caller: string) {
  let complete: ReturnType<typeof newestFirst>[number] | undefined
  let partial: typeof complete
  let completeHistory: SDKMessage[] | undefined
  const precedes = (left: NonNullable<typeof complete>, right: typeof complete): boolean =>
    right === undefined || left.createdAt > right.createdAt ||
    (left.createdAt === right.createdAt && left.id.localeCompare(right.id) >= 0)

  await scanSessionMessagePages<SDKMessage>(client, { sessionID, caller }, (page, { atEnd, firstPage }) => {
    if (firstPage) {
      complete = undefined
      partial = undefined
      completeHistory = atEnd ? page : undefined
    }
    const sorted = newestFirst(page)
    const full = findNewestCompleteMessage(sorted)
    const useful = sorted.find(({ stored }) => stored?.agent || stored?.model)
    if (full && precedes(full, complete)) complete = full
    if (useful && precedes(useful, partial)) partial = useful
    if (complete && complete.createdAt > (page[0]?.info?.time?.created ?? Number.NEGATIVE_INFINITY)) return "stop"
  })

  return { prevMessage: complete?.stored ?? partial?.stored ?? null, completeHistory }
}

export async function readFirstSDKAgent(client: OpencodeClient, sessionID: string, caller: string): Promise<string | null> {
  return await readOldestSessionValue<SDKMessage, string>(client, { sessionID, caller },
    (messages) => findFirstMessageWithAgentFromMessages(messages) ?? undefined) ?? null
}

export function findFirstMessageWithAgentFromMessages(messages: readonly SDKMessage[]): string | null {
  const sortedMessages = [...messages].sort((left, right) => {
    const leftTime = left.info?.time?.created ?? Number.POSITIVE_INFINITY
    const rightTime = right.info?.time?.created ?? Number.POSITIVE_INFINITY
    if (leftTime !== rightTime) return leftTime - rightTime
    const leftId = typeof left.id === "string" ? left.id : ""
    const rightId = typeof right.id === "string" ? right.id : ""
    return leftId.localeCompare(rightId)
  })

  for (const msg of sortedMessages) {
    const stored = convertSDKMessageToStoredMessage(msg)
    if (stored?.agent) {
      return stored.agent
    }
  }

  return null
}

export async function findNearestMessageWithFieldsFromSDK(
  client: OpencodeClient,
  sessionID: string,
): Promise<StoredMessage | null> {
  // The newest message carrying both an agent and a model wins outright, so
  // finding one in the newest window gives exactly the full-history answer.
  // Only a window without one needs the whole session: the partial-field
  // fallback must see every message to pick the same one it always did.
  const recent = await fetchSDKMessages(client, sessionID, { limit: NEAREST_MESSAGE_RECENT_WINDOW })
  if (recent) {
    const complete = findNewestCompleteMessage(newestFirst(recent))?.stored
    if (complete) {
      return complete
    }
  }
  const messages = await fetchSDKMessages(client, sessionID)
  return messages ? findNearestMessageWithFieldsFromMessages(messages) : null
}

export async function findFirstMessageWithAgentFromSDK(
  client: OpencodeClient,
  sessionID: string,
): Promise<string | null> {
  const messages = await fetchSDKMessages(client, sessionID)
  return messages ? findFirstMessageWithAgentFromMessages(messages) : null
}
