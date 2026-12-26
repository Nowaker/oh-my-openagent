import { isRecord } from "@oh-my-opencode/utils"

/**
 * A background compaction summarizes a session while its turn goes on. OpenCode stores its result behind
 * everything written by then, as two messages: a marker (a user message whose compaction part has `background`)
 * and the summary. They are nobody's prompt and nobody's answer, so OMO looks past them wherever it reads the
 * newest messages as the state of the session. An ordinary compaction is not one of these: the turn stands still
 * for it.
 */

type HistoryMessage = { readonly info?: unknown; readonly parts?: unknown }
const rawPageSizes = new WeakMap<object, number>()

export function rawSessionMessagePageSize(response: unknown, visibleSize: number): number {
  return typeof response === "object" && response !== null ? rawPageSizes.get(response) ?? visibleSize : visibleSize
}

function filteredResponse(response: unknown, rows: readonly unknown[], rawSize: number): object {
  const filtered = isRecord(response) && !Array.isArray(response) ? { ...response, data: rows } : rows
  rawPageSizes.set(filtered, rawSize)
  return filtered
}

function partsOf(message: HistoryMessage): readonly unknown[] {
  return Array.isArray(message.parts) ? message.parts : []
}

function isMarkerPart(part: unknown): boolean {
  return isRecord(part) && part["type"] === "compaction" && isRecord(part["background"])
}

/** The summary's text names its job, so a page that holds only the summary is enough to recognize it. */
function isSummaryPart(part: unknown): boolean {
  if (!isRecord(part) || !isRecord(part["metadata"])) return false
  const engine = part["metadata"]["opencode"]
  return isRecord(engine) && typeof engine["backgroundCompaction"] === "string"
}

/**
 * The same array when there is no background compaction in it. An OpenCode without `background` in its schema strips it
 * from some replies, so a marker also counts by its summary, which names it as its parent. `markers` carries those
 * names to a page read after this one: the summary is the newer of the two.
 */
export function withoutBackgroundCompactions<T>(messages: readonly T[], markers = new Set<unknown>()): readonly T[] {
  for (const message of messages) {
    if (!isRecord(message) || !isRecord(message["info"]) || !partsOf(message).some(isSummaryPart)) continue
    if (typeof message["info"]["parentID"] === "string") markers.add(message["info"]["parentID"])
  }
  const inPair = (message: T): boolean =>
    isRecord(message) &&
    (partsOf(message).some((part) => isMarkerPart(part) || isSummaryPart(part)) ||
      (isRecord(message["info"]) && markers.has(message["info"]["id"])))
  return messages.some(inPair) ? messages.filter((message) => !inPair(message)) : messages
}

function messagesIn(response: unknown): readonly unknown[] | undefined {
  if (Array.isArray(response)) return response
  return isRecord(response) && Array.isArray(response["data"]) ? response["data"] : undefined
}

/** OpenCode names the oldest message of a page in this header while older ones remain. */
function olderCursor(response: unknown): string | undefined {
  const raw = isRecord(response) ? response["response"] : undefined
  const headers = isRecord(raw) ? raw["headers"] : undefined
  if (!isRecord(headers) || typeof headers["get"] !== "function") return undefined
  const cursor: unknown = headers["get"]("x-next-cursor")
  return typeof cursor === "string" && cursor !== "" ? cursor : undefined
}

/**
 * Reads messages without background compactions. OpenCode cuts a page before they are left out here, and OMO takes a
 * page shorter than its limit for the start of the history, so the missing messages are read behind it. Each request
 * asks for exactly as many as are missing: the last response's cursor then belongs to the oldest message returned.
 */
async function readWithoutPairs(read: (args: unknown[]) => Promise<unknown>, args: unknown[]): Promise<unknown> {
  const first = await read(args)
  const page = messagesIn(first)
  if (page === undefined) return first
  const markers = new Set<unknown>()
  let kept = withoutBackgroundCompactions(page, markers)
  if (kept === page) return first
  let rawSize = rawSessionMessagePageSize(first, page.length)

  const [options, ...rest] = args
  const query = isRecord(options) && isRecord(options["query"]) ? options["query"] : {}
  if (query["order"] === "asc" || query["after"] !== undefined) {
    return filteredResponse(first, kept, rawSize)
  }
  const limit = typeof query["limit"] === "number" ? query["limit"] : 0
  let last = first
  while (kept.length < limit) {
    const before = olderCursor(last)
    if (before === undefined) break
    const next = { ...(options as object), query: { ...query, limit: limit - kept.length, before } }
    last = await read([next, ...rest])
    const older = messagesIn(last)
    // A page that is only partly there would pass for the start of the history; a failed read does not.
    if (older === undefined) return last
    rawSize += rawSessionMessagePageSize(last, older.length)
    kept = [...withoutBackgroundCompactions(older, markers), ...kept]
  }
  return filteredResponse(last, kept, rawSize)
}

/** `client` with `session.messages` leaving background compactions out, so no reader has to know about them. */
export function hideBackgroundCompactions<T extends object>(client: T): T {
  const sessions = new WeakMap<object, object>()
  const wrapSession = (session: object): object => {
    const wrapped = new Proxy(session, {
      get(target, key, receiver) {
        const value: unknown = Reflect.get(target, key, receiver)
        if (key !== "messages" || typeof value !== "function") return value
        return (...args: unknown[]) => readWithoutPairs(async (input) => Reflect.apply(value, target, input), args)
      },
    })
    sessions.set(session, wrapped)
    return wrapped
  }
  return new Proxy(client, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver)
      if (key !== "session" || typeof value !== "object" || value === null) return value
      return sessions.get(value) ?? wrapSession(value)
    },
  })
}

type PluginEvent = { type: string; properties?: unknown }

/** Whether this `session.compacted` is about a background compaction: the turn went on, so nothing is to be restored. */
export function isBackgroundCompacted(event: PluginEvent): boolean {
  return event.type === "session.compacted" && isRecord(event.properties) && event.properties["background"] === true
}

function messageIDOf(properties: Record<string, unknown>): unknown {
  const info = isRecord(properties["info"]) ? properties["info"] : undefined
  const part = isRecord(properties["part"]) ? properties["part"] : undefined
  return info?.["id"] ?? part?.["messageID"] ?? properties["messageID"]
}

/**
 * Drops the message events of background compactions: the first one is a user message without parts and looks like
 * a new prompt. OpenCode names both messages when the summary is ready, before it stores them, and their events can
 * still come after a later compaction, so a session's pairs are kept until it is deleted. The
 * `session.compacted` that follows is passed on with `background: true`.
 */
export function createBackgroundCompactionEventFilter(): <T extends PluginEvent>(event: T) => T | undefined {
  const messages = new Map<string, Set<unknown>>()
  const applied = new Set<string>()

  return (event) => {
    const properties = isRecord(event.properties) ? event.properties : undefined
    const sessionID = properties?.["sessionID"]
    if (properties === undefined) return event
    switch (event.type) {
      case "session.compaction.background.updated": {
        const job = properties["compaction"]
        if (typeof sessionID === "string" && isRecord(job) && typeof job["markerID"] === "string") {
          const known = messages.get(sessionID) ?? new Set()
          messages.set(sessionID, known.add(job["markerID"]).add(job["summaryID"]))
        }
        return event
      }
      case "session.compaction.background.ended":
        if (typeof sessionID === "string" && properties["outcome"] === "applied") applied.add(sessionID)
        return event
      case "session.compacted":
        return typeof sessionID === "string" && applied.delete(sessionID)
          ? { ...event, properties: { ...properties, background: true } }
          : event
      case "message.updated":
      case "message.part.updated":
      case "message.part.delta": {
        const messageID = messageIDOf(properties)
        if (typeof messageID !== "string") return event
        for (const known of messages.values()) if (known.has(messageID)) return undefined
        return event
      }
      case "session.deleted": {
        const info = properties["info"]
        const deleted = sessionID ?? (isRecord(info) ? info["id"] : undefined)
        if (typeof deleted === "string") {
          messages.delete(deleted)
          applied.delete(deleted)
        }
        return event
      }
      default:
        return event
    }
  }
}
