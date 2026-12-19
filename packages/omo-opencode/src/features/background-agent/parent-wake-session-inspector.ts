import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import { isRecord, log } from "../../shared"
import { DEFAULT_PROMPT_DISPATCH_TIMEOUT_MS, withDispatchTimeout } from "@oh-my-opencode/utils/prompt-async-gate/timing"
import type { PromptDispatchClient, PromptMessagesQuery } from "@oh-my-opencode/utils/prompt-async-gate/types"
import { getErrorText } from "./error-classifier"
import type { PendingParentWake } from "./parent-wake-dedupe"
import type { ParentWakeHistory, ParentWakeSessionMessage } from "./parent-wake-session-message"
import { unrefTimerHandle } from "./parent-wake-timer-handle"
import {
  getParentWakeSessionHistoryDeferralDecision,
  hasAssistantOrToolOutputAfterParentWake,
  hasAssistantOutputAfterParentWakeAdmission,
  hasRecordedParentWakePromptMessage,
  parentWakeUserMessageIsInProgress,
  type ToolWaitDeferralDecision,
} from "./parent-wake-session-history"

const MAX_WAKE_HISTORY_ROWS = 512
/**
 * A repeat read starts with this many of the newest rows and reuses the previous snapshot for everything older. On
 * m4max (2026-12-18) a held wake re-read four 512-row pages of a 16k-message parent every 1.3 s, and a receipt check
 * nine pages every 7 s; each page made OpenCode look up 2,000 part rows, about 1 s on a 106 GB database under memory
 * pressure.
 */
const INCREMENTAL_FIRST_ROWS = 50
const INCREMENTAL_MAX_PAGES = 3
// A snapshot is read in full again after this long, which bounds how long a missed change in an older row can last.
const SNAPSHOT_MAX_AGE_MS = 60_000
// OpenCode's busy log names a request's caller by its user agent; the shared plugin client of an OpenCode process sends none.
const HISTORY_REQUEST_HEADERS = { "User-Agent": "oh-my-openagent" } as const

type HistoryPart = NonNullable<ParentWakeSessionMessage["parts"]>[number]
type WireHistoryRow = Omit<ParentWakeSessionMessage, "parts"> & {
  readonly parts?: readonly (Omit<HistoryPart, "time" | "metadata" | "synthetic"> & {
    readonly time?: HistoryPart["time"] | null
    readonly metadata?: HistoryPart["metadata"] | null
    readonly synthetic?: boolean | null
  })[]
}

type ParentWakeSessionInspectorClient = {
  readonly session: {
    readonly messages: (input: {
      readonly path: { readonly id: string }
      readonly query: PromptMessagesQuery
      readonly headers?: Readonly<Record<string, string>>
      readonly signal?: AbortSignal
    }) => Promise<unknown>
  }
}

type ParentWakeSessionInspectorOptions = {
  readonly directory: string
  readonly acceptedMessageSkewMs: number
  readonly toolCallDeferMaxMs: number
  readonly userMessageInProgressWindowMs: number
  readonly parentSessionActivityInProgressWindowMs?: number
}

export class ParentWakeSessionInspector {
  private recentParentSessionActivity: Map<string, number> = new Map()

  constructor(
    private readonly client: ParentWakeSessionInspectorClient,
    private readonly options: ParentWakeSessionInspectorOptions,
  ) {}

  recordActivity(sessionID: string): void {
    this.recentParentSessionActivity.set(sessionID, Date.now())
  }

  hasRecentActivity(sessionID: string): boolean {
    const windowMs = this.options.parentSessionActivityInProgressWindowMs ?? 0
    if (windowMs <= 0) {
      return false
    }
    const lastActivityAt = this.recentParentSessionActivity.get(sessionID)
    if (lastActivityAt === undefined) {
      return false
    }
    if (Date.now() - lastActivityAt <= windowMs) {
      return true
    }
    this.recentParentSessionActivity.delete(sessionID)
    return false
  }

  async isUserMessageInProgress(sessionID: string, snapshot = this.loadMessages(sessionID)): Promise<boolean> {
    const messages = (await snapshot)?.messages
    return parentWakeUserMessageIsInProgress({
      messages,
      windowMs: this.options.userMessageInProgressWindowMs,
    })
  }

  async shouldDeferForHistory(sessionID: string, wake: PendingParentWake, snapshot = this.loadMessages(sessionID)): Promise<ToolWaitDeferralDecision> {
    const messages = (await snapshot)?.messages
    return getParentWakeSessionHistoryDeferralDecision({
      sessionID,
      messages,
      wake,
      toolCallDeferMaxMs: this.options.toolCallDeferMaxMs,
    })
  }

  async hasRecordedPromptMessageAfterDispatchedWake(sessionID: string, wake: PendingParentWake): Promise<boolean> {
    const messages = (await this.loadMessages(sessionID))?.messages
    return hasRecordedParentWakePromptMessage({
      messages,
      wake,
      acceptedMessageSkewMs: this.options.acceptedMessageSkewMs,
    })
  }

  async hasAssistantOutputAfterAdmittedWake(sessionID: string, wake: PendingParentWake): Promise<boolean> {
    const messages = (await this.loadMessages(sessionID))?.messages
    return hasAssistantOutputAfterParentWakeAdmission({
      messages,
      wake,
    })
  }

  async hasAssistantOrToolOutputAfterDispatchedWake(sessionID: string, wake: PendingParentWake): Promise<boolean> {
    const messages = (await this.loadMessages(sessionID))?.messages
    return hasAssistantOrToolOutputAfterParentWake({
      messages,
      wake,
    })
  }

  shutdown(): void {
    this.recentParentSessionActivity.clear()
  }

  async loadMessages(sessionID: string, scanOlder = false,
    enough?: (messages: readonly ParentWakeSessionMessage[]) => boolean, since?: number): Promise<ParentWakeHistory | undefined> {
    return readParentWakeSessionMessages(this.client, { sessionID, directory: this.options.directory, scanOlder, enough, since })
  }
}

/**
 * Reads the parent's history newest page first. With `scanOlder` it follows older pages until the history ends, or,
 * given `since`, until a page's oldest row was created before it: the snapshot is then complete for every row since.
 */
export async function readParentWakeSessionMessages(
  client: PromptDispatchClient,
  input: { readonly sessionID: string; readonly directory: string; readonly scanOlder?: boolean;
    readonly enough?: (messages: readonly ParentWakeSessionMessage[]) => boolean; readonly since?: number },
): Promise<ParentWakeHistory | undefined> {
  const { sessionID, directory } = input
  const abort = new AbortController()
  const pages: ParentWakeSessionMessage[][] = []
  const cursors = new Set<string>()
  const snapshot = (complete: boolean): ParentWakeHistory | undefined =>
    pages.length > 0 ? { messages: [...pages].reverse().flat(), complete } : undefined
  const readPage = async (limit: number, before: string | undefined) => {
    const request = client.session?.messages?.({ path: { id: sessionID },
      query: { directory, limit, ...(before && { before }) }, headers: HISTORY_REQUEST_HEADERS, signal: abort.signal })
    if (!request) return undefined
    const response = await request
    if (abort.signal.aborted || (isRecord(response) && response.error != null)) return undefined
    const messages: unknown = Array.isArray(response) ? response : isRecord(response) ? response.data : undefined
    if (!Array.isArray(messages) || messages.length > limit || !messages.every(isParentWakeHistoryRow)) {
      log("[background-agent] Malformed parent wake history:", { sessionID })
      return undefined
    }
    const raw = isRecord(response) ? response.response : undefined
    const headers = isRecord(raw) && isRecord(raw.headers) ? raw.headers : undefined
    const cursorReadable = typeof headers?.get === "function"
    const cursor = headers && typeof headers.get === "function" ? headers.get("x-next-cursor") : undefined
    return { page: messages.map(normalizeHistoryRow), cursorReadable, cursor: typeof cursor === "string" && cursor ? cursor : undefined }
  }
  const scan = async (from?: string): Promise<ParentWakeHistory | undefined> => {
    let before = from
    while (!abort.signal.aborted) {
      const read = await readPage(MAX_WAKE_HISTORY_ROWS, before)
      if (!read) return snapshot(false)
      const page = read.page
      pages.push(page)
      if (input.since !== undefined && createdBefore(page[0], input.since)) return snapshot(true)
      if (!read.cursor) return snapshot(read.cursorReadable || page.length < MAX_WAKE_HISTORY_ROWS)
      if (!input.scanOlder || page.length === 0 || cursors.has(read.cursor) || (pages.length === 1 && input.enough?.(page))) {
        return snapshot(false)
      }
      cursors.add(read.cursor)
      before = read.cursor
    }
    return snapshot(false)
  }
  const key = `${sessionID}\0${directory}`
  const floor = (history: ParentWakeHistory) =>
    history.complete && input.since !== undefined && createdBefore(history.messages[0], input.since) ? input.since : undefined
  const read = async (): Promise<ParentWakeHistory | undefined> => {
    const previous = savedSnapshots.get(key)
    if (previous && usable(previous, input)) {
      const reused = await readNewest(previous, readPage)
      if (reused) {
        remember(key, { ...previous, messages: reused.messages })
        return reused
      }
    }
    if (previous && extendable(previous, input)) {
      // An older floor than the snapshot's: its rows stay, and only the pages below its oldest row are read.
      const reused = await readNewest(previous, readPage)
      const older = reused && await scan(rowID(reused.messages[0]))
      if (reused && older && !abort.signal.aborted) {
        const history = { messages: [...older.messages, ...reused.messages], complete: older.complete }
        remember(key, { messages: history.messages, complete: history.complete, since: floor(history), readAt: previous.readAt })
        return history
      }
      pages.length = 0
      cursors.clear()
    }
    const history = await scan()
    if (history && !abort.signal.aborted) {
      remember(key, { messages: history.messages, complete: history.complete, since: floor(history), readAt: Date.now() })
    }
    return history
  }
  try {
    return await withDispatchTimeout(read(), DEFAULT_PROMPT_DISPATCH_TIMEOUT_MS, "Parent wake history")
  } catch (error) {
    const errorText =
      error instanceof Error ? `${error.name}: ${error.message}` : getErrorText(error) || String(error)
    log("[background-agent] Failed to inspect parent session messages for wake safety:", {
      sessionID,
      error: errorText,
    })
    return snapshot(false)
  } finally {
    abort.abort()
  }
}

/** The last full read of a parent, for reusing its older rows. `since` is the floor it is complete back to; none: all. */
type SavedSnapshot = {
  readonly messages: readonly ParentWakeSessionMessage[]
  readonly complete: boolean
  readonly since: number | undefined
  readonly readAt: number
}

/*
 * One snapshot per parent session and directory for the whole process. Every client object reaches the same rows: the
 * in-process client, the live-server client, and the wrapper `resumeStoredParentWake` builds on each call. Keyed per
 * client object, that wrapper never found a snapshot, and each recovery read the parent's whole history again: on
 * m4max (2026-12-19) walks of 5-11 pages of 512 rows about once a minute per parent, a large share of the 204 GB of
 * part JSON OpenCode re-read for history requests in 40 h.
 */
const savedSnapshots = new Map<string, SavedSnapshot & { timer?: ReturnType<typeof setTimeout> }>()

export function resetParentWakeHistorySnapshotsForTesting(): void {
  for (const snapshot of savedSnapshots.values()) clearTimeout(snapshot.timer)
  savedSnapshots.clear()
}

function remember(key: string, snapshot: SavedSnapshot): void {
  const previous = savedSnapshots.get(key)
  if (previous?.timer && previous.readAt === snapshot.readAt) {
    savedSnapshots.set(key, { ...snapshot, timer: previous.timer })
    return
  }
  clearTimeout(previous?.timer)
  // A parent read no more is forgotten, so its rows are not held after its wakes settle.
  const timer = setTimeout(() => {
    if (savedSnapshots.get(key)?.readAt === snapshot.readAt) savedSnapshots.delete(key)
  }, Math.max(0, snapshot.readAt + SNAPSHOT_MAX_AGE_MS - Date.now()))
  unrefTimerHandle(timer)
  savedSnapshots.set(key, { ...snapshot, timer })
}

function fresh(snapshot: SavedSnapshot): boolean {
  return Date.now() - snapshot.readAt < SNAPSHOT_MAX_AGE_MS && snapshot.messages.length > 0
}

function usable(snapshot: SavedSnapshot, input: { readonly scanOlder?: boolean; readonly since?: number }): boolean {
  if (!fresh(snapshot)) return false
  if (!input.scanOlder) return true
  return snapshot.complete && (snapshot.since === undefined || (input.since !== undefined && input.since >= snapshot.since))
}

/** A fresh snapshot complete back to a later floor than the one asked for, which reading below it can extend. */
function extendable(snapshot: SavedSnapshot, input: { readonly scanOlder?: boolean; readonly since?: number }): boolean {
  return fresh(snapshot) && input.scanOlder === true && snapshot.complete && snapshot.since !== undefined &&
    (input.since === undefined || input.since < snapshot.since)
}

/**
 * The previous snapshot with its newest rows read again: the newest rows first, then older pages until one starts at a
 * row the snapshot holds with only finished rows before it. Rows past that point can change only by being removed from
 * the end, which the fresh pages replace; an unfinished row (a turn or tool still running) is always read again.
 * Undefined when no page lines up within a few pages; the caller then reads the history in full.
 */
async function readNewest(
  previous: SavedSnapshot,
  readPage: (limit: number, before: string | undefined) => Promise<{ readonly page: ParentWakeSessionMessage[];
    readonly cursor: string | undefined } | undefined>,
): Promise<ParentWakeHistory | undefined> {
  const index = new Map(previous.messages.map((row, at) => [rowID(row), at] as const))
  const unsettled = previous.messages.findIndex((row) => !settled(row))
  const boundary = unsettled < 0 ? previous.messages.length : unsettled
  const pages: ParentWakeSessionMessage[][] = []
  let before: string | undefined
  for (let count = 0; count < INCREMENTAL_MAX_PAGES; count++) {
    const read = await readPage(count === 0 ? INCREMENTAL_FIRST_ROWS : MAX_WAKE_HISTORY_ROWS, before)
    if (!read || read.page.length === 0) return undefined
    pages.push(read.page)
    const at = index.get(rowID(read.page[0]))
    if (at !== undefined && at <= boundary) {
      return { messages: [...previous.messages.slice(0, at), ...[...pages].reverse().flat()], complete: previous.complete }
    }
    if (!read.cursor) return undefined
    before = read.cursor
  }
  return undefined
}

function rowID(row: ParentWakeSessionMessage | undefined): string | undefined {
  return row?.info?.id ?? row?.id
}

function settled(row: ParentWakeSessionMessage): boolean {
  const role = row.info?.role ?? row.role
  if (role === "assistant" && (row.info?.time?.completed ?? row.time?.completed) === undefined) return false
  return (row.parts ?? []).every((part) => part.state?.status === undefined ||
    part.state.status === "completed" || part.state.status === "error")
}

function createdBefore(row: ParentWakeSessionMessage | undefined, since: number): boolean {
  const created = row?.info?.time?.created ?? row?.time?.created
  return typeof created === "number" && Number.isFinite(created) && created < since
}

function isParentWakeHistoryRow(row: unknown): row is WireHistoryRow {
  if (!isPlainRecord(row) || (row.info !== undefined && !isPlainRecord(row.info))) return false
  const info = isPlainRecord(row.info) ? row.info : row
  const role = info.role ?? row.role
  if (role !== "user" && role !== "assistant" && role !== "tool") return false
  if ((info.id !== undefined && typeof info.id !== "string") ||
    (info.parentID !== undefined && typeof info.parentID !== "string") ||
    (row.id !== undefined && typeof row.id !== "string") ||
    (info.time !== undefined && !isPlainRecord(info.time))) return false
  if (row.parts === undefined) return true
  return Array.isArray(row.parts) && row.parts.every((part: unknown) =>
    isPlainRecord(part) && typeof part.type === "string" &&
    (part.text === undefined || typeof part.text === "string") &&
    (part.id === undefined || typeof part.id === "string") &&
    (part.synthetic == null || typeof part.synthetic === "boolean") &&
    (part.time === undefined || (part.type === "text" && part.time === null) || isPlainRecord(part.time)) &&
    (part.state === undefined || isPlainRecord(part.state)) &&
    (part.metadata == null || isPlainRecord(part.metadata)),
  )
}

function normalizeHistoryRow(row: WireHistoryRow): ParentWakeSessionMessage {
  if (!row.parts) return { ...row, parts: undefined }
  return { ...row, parts: row.parts.map(({ time, metadata, synthetic, ...part }) => ({ ...part,
    ...(time != null && { time }), ...(metadata != null && { metadata }), ...(synthetic != null && { synthetic }),
  })) }
}
