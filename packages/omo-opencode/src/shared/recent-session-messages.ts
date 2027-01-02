import { isRecord } from "@oh-my-opencode/utils"
import { rawSessionMessagePageSize } from "./background-compaction"
import { log } from "./logger"
import { normalizeSDKResponse } from "./normalize-sdk-response"

export const SESSION_MESSAGE_PAGE_SIZE = 50
const LOOKUP_PAGES = 10
const DEEP_PAGE_SIZE = 200

type MessageQuery = { directory?: string; limit?: number; before?: string; after?: string; order?: "asc"; parts?: false }
type SessionMessagesClient = {
  session: { messages: (input: { path: { id: string }; query?: MessageQuery }) => Promise<unknown> }
}
type MessageRow = { info?: { id?: string } }
type ScanInput = { sessionID: string; directory?: string; caller: string; oldestFirst?: boolean; parts?: false; onResponse?: (response: unknown) => void }
type PageState = { atEnd: boolean; afterBudget: boolean; firstPage: boolean }
type PageVisitor<T> = (page: T[], state: PageState) => "stop" | "limit" | void

export function messageResponseHeader(response: unknown, name: string): string | undefined {
  const raw = isRecord(response) ? response["response"] : undefined
  const headers = isRecord(raw) ? raw["headers"] : undefined
  if (!isRecord(headers) || typeof headers["get"] !== "function") return undefined
  const value: unknown = headers["get"](name)
  return typeof value === "string" && value !== "" ? value : undefined
}

function nextLink(response: unknown): URLSearchParams | undefined {
  const link = messageResponseHeader(response, "link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1]
  if (!link) return undefined
  try {
    return new URL(link, "http://localhost").searchParams
  } catch (error) {
    if (!(error instanceof TypeError)) throw error
    return undefined
  }
}

/** Visits one page at a time. The budget is advisory unless the visitor stops at it. */
export async function scanSessionMessagePages<T extends MessageRow>(
  client: SessionMessagesClient,
  input: ScanInput,
  visit: PageVisitor<T>,
): Promise<"matched" | "end" | "limit"> {
  const direction = input.oldestFirst ? "after" : "before"
  const seenCursors = new Set<string>()
  const seenBoundaries = new Set<string>()
  const path = { id: input.sessionID }
  const query = {
    ...(input.directory === undefined ? {} : { directory: input.directory }),
    ...(input.parts === false ? { parts: false as const } : {}),
  }
  async function readFullHistory(reason: string): Promise<"end"> {
    log(`[${input.caller}] Falling back to full session history`, { sessionID: input.sessionID, reason })
    const response = await client.session.messages({ path, ...(Object.keys(query).length > 0 && { query }) })
    input.onResponse?.(response)
    if (!isPage(response)) throw new Error(`Reading full session history failed: ${reason}`, { cause: response })
    visit(normalizeSDKResponse(response, [] as T[]), { atEnd: true, afterBudget: false, firstPage: true })
    return "end"
  }

  let cursor: string | undefined
  let rowsRead = 0
  let total: number | undefined
  for (let pageNumber = 1; ; pageNumber++) {
    const limit = pageNumber > LOOKUP_PAGES ? DEEP_PAGE_SIZE : SESSION_MESSAGE_PAGE_SIZE
    let response: unknown
    try {
      response = await client.session.messages({
        path,
        query: { ...query, limit,
          ...(cursor !== undefined ? { [direction]: cursor } : input.oldestFirst ? { order: "asc" } : {}),
        },
      })
    } catch (error) {
      if (!(error instanceof Error)) throw error
      return readFullHistory(String(error))
    }
    input.onResponse?.(response)
    if (!isPage(response)) {
      return readFullHistory(`Reading messages ${cursor === undefined ? `for ${input.sessionID}` : `${direction} ${cursor}`} failed`)
    }
    const page = normalizeSDKResponse(response, [] as T[])
    const link = nextLink(response)
    const headerCursor = messageResponseHeader(response, "x-next-cursor")
    const linkedCursor = link?.get(direction) || undefined
    const oppositeDirection = direction === "before" ? "after" : "before"
    const nextCursor = link?.has(oppositeDirection) || (linkedCursor && headerCursor && linkedCursor !== headerCursor)
      ? undefined : headerCursor ?? linkedCursor
    const advertisedTotal = messageResponseHeader(response, "x-total-count")
    if (advertisedTotal !== undefined && /^\d+$/.test(advertisedTotal)) total = Number(advertisedTotal)
    const rawSize = rawSessionMessagePageSize(response, page.length)
    rowsRead += rawSize
    const atEnd = nextCursor === undefined && messageResponseHeader(response, "link") === undefined && headerCursor === undefined &&
      (total !== undefined ? rowsRead === total : rawSize !== limit && (cursor === undefined || rawSize < limit))
    if (input.oldestFirst && !(atEnd && total === rowsRead) && (!linkedCursor || linkedCursor !== nextCursor)) {
      return readFullHistory("Message response did not prove oldest-first ordering")
    }
    if ((nextCursor !== undefined && seenCursors.has(nextCursor)) ||
      page.some(({ info }) => info?.id !== undefined && seenBoundaries.has(info.id))) {
      return readFullHistory(`Reading messages ${direction} ${cursor} returned a repeated cursor or page`)
    }
    const decision = visit(page, { atEnd, afterBudget: pageNumber >= LOOKUP_PAGES, firstPage: pageNumber === 1 })
    if (decision === "stop") return "matched"
    if (atEnd) return "end"
    if (decision === "limit") {
      log(`[${input.caller}] Session message lookup reached its optional page limit`, { sessionID: input.sessionID, pages: pageNumber })
      return "limit"
    }
    const boundary = (input.oldestFirst ? page.at(-1) : page[0])?.info?.id
    if (boundary !== undefined) seenBoundaries.add(boundary)
    if (nextCursor === undefined) return readFullHistory(`No usable ${direction} cursor before the end of history`)
    cursor = nextCursor
    seenCursors.add(cursor)
  }
}

export async function readOldestSessionValue<T extends MessageRow, V>(
  client: SessionMessagesClient,
  input: ScanInput,
  select: (messages: T[], atEnd: boolean) => V | undefined,
): Promise<V | undefined> {
  let result: V | undefined
  await scanSessionMessagePages<T>(client, { ...input, oldestFirst: true }, (page, { atEnd }) => {
    result = select(page, atEnd)
    return result === undefined ? undefined : "stop"
  })
  return result
}

export async function readRecentSessionMessages<T extends MessageRow>(
  client: SessionMessagesClient,
  input: { sessionID: string; directory?: string },
  enough: (messages: T[]) => boolean,
): Promise<T[]> {
  let messages: T[] = []
  await scanSessionMessagePages<T>(client, { ...input, caller: "readRecentSessionMessages" }, (page, { firstPage }) => {
    messages = firstPage ? page : [...page, ...messages]
    if (enough(messages)) return "stop"
  })
  return messages
}

export function includesAssistantMessage(messages: readonly { info?: { role?: string } }[]): boolean {
  return messages.some((message) => message.info?.role === "assistant")
}

function isPage(response: unknown): boolean {
  if (Array.isArray(response)) return true
  return isRecord(response) && response["error"] == null && Array.isArray(response["data"])
}
