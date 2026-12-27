import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import { isRecord, log } from "../../shared"
import { DEFAULT_PROMPT_DISPATCH_TIMEOUT_MS, withDispatchTimeout } from "@oh-my-opencode/utils/prompt-async-gate/timing"
import type { PromptDispatchClient, PromptMessagesQuery } from "@oh-my-opencode/utils/prompt-async-gate/types"
import { getErrorText } from "./error-classifier"
import type { PendingParentWake } from "./parent-wake-dedupe"
import type { ParentWakeHistory, ParentWakeSessionMessage } from "./parent-wake-session-message"
import {
  getParentWakeSessionHistoryDeferralDecision,
  hasAssistantOrToolOutputAfterParentWake,
  hasAssistantOutputAfterParentWakeAdmission,
  hasRecordedParentWakePromptMessage,
  parentWakeUserMessageIsInProgress,
  type ToolWaitDeferralDecision,
} from "./parent-wake-session-history"

const MAX_WAKE_HISTORY_ROWS = 512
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
    readonly get?: (input: { readonly path: { readonly id: string }; readonly query: { readonly directory: string } }) => Promise<unknown>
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
    enough?: (messages: readonly ParentWakeSessionMessage[]) => boolean, since?: number,
    hasAll?: (messages: readonly ParentWakeSessionMessage[]) => boolean): Promise<ParentWakeHistory | undefined> {
    return readParentWakeSessionMessages(this.client, { sessionID, directory: this.options.directory, scanOlder, enough, since, hasAll })
  }

  /** Whether the session has an undo the next stored message makes final. True as well when that cannot be read. */
  async hasPendingUndo(sessionID: string): Promise<boolean> {
    if (!this.client.session.get) return false
    const response = await this.client.session.get({ path: { id: sessionID }, query: { directory: this.options.directory } })
    if (!isRecord(response) || response.error != null || !isRecord(response.data)) return true
    return response.data.revert != null
  }

  async loadNewestMessage(sessionID: string): Promise<ParentWakeSessionMessage | undefined> {
    return (await readParentWakeSessionMessages(this.client, { sessionID, directory: this.options.directory, limit: 1 }))?.messages.at(-1)
  }
}

/**
 * Reads the parent's history newest page first. With `scanOlder` it follows older pages until the history ends, or,
 * given `since`, until a page's oldest row was created before it: the snapshot is then complete for every row since.
 * It goes on past `since` while `hasAll` misses something, or while the step that ran when a notice arrived is not in it.
 * Of each page only what a wake decision reads is kept.
 */
export async function readParentWakeSessionMessages(
  client: PromptDispatchClient,
  input: { readonly sessionID: string; readonly directory: string; readonly scanOlder?: boolean; readonly limit?: number;
    readonly enough?: (messages: readonly ParentWakeSessionMessage[]) => boolean; readonly since?: number;
    readonly hasAll?: (messages: readonly ParentWakeSessionMessage[]) => boolean },
): Promise<ParentWakeHistory | undefined> {
  const { sessionID, directory, limit = MAX_WAKE_HISTORY_ROWS } = input
  const abort = new AbortController()
  const pages: ParentWakeSessionMessage[][] = []
  const cursors = new Set<string>()
  const snapshot = (complete: boolean, fromStart = false): ParentWakeHistory | undefined =>
    pages.length > 0 ? { messages: [...pages].reverse().flat(), complete, ...(fromStart && { fromStart }) } : undefined
  const scan = async (): Promise<ParentWakeHistory | undefined> => {
    let before: string | undefined
    while (!abort.signal.aborted) {
      const request = client.session?.messages?.({ path: { id: sessionID },
        query: { directory, limit, ...(before && { before }) }, headers: HISTORY_REQUEST_HEADERS, signal: abort.signal })
      if (!request) return snapshot(false)
      const response = await request
      if (abort.signal.aborted || (isRecord(response) && response.error != null)) return snapshot(false)
      const messages: unknown = Array.isArray(response) ? response : isRecord(response) ? response.data : undefined
      if (!Array.isArray(messages) || messages.length > limit || !messages.every(isParentWakeHistoryRow)) {
        log("[background-agent] Malformed parent wake history:", { sessionID })
        return snapshot(false)
      }
      const raw = isRecord(response) ? response.response : undefined
      const headers = isRecord(raw) && isRecord(raw.headers) ? raw.headers : undefined
      const cursorReadable = typeof headers?.get === "function"
      const cursor = headers && typeof headers.get === "function" ? headers.get("x-next-cursor") : undefined
      const page = messages.map(normalizeHistoryRow)
      pages.push(page)
      if (input.since !== undefined && createdBefore(page[0], input.since)) {
        const read = snapshot(true)
        if (read && !startsAfterRunningStep(read.messages) && (input.hasAll?.(read.messages) ?? true)) return read
      }
      if (typeof cursor !== "string" || !cursor) {
        const ended = cursorReadable || messages.length < limit
        return snapshot(ended, ended)
      }
      if (!input.scanOlder || messages.length === 0 || cursors.has(cursor) || (pages.length === 1 && input.enough?.(page))) {
        return snapshot(false)
      }
      cursors.add(cursor)
      before = cursor
    }
    return snapshot(false)
  }
  try {
    return await withDispatchTimeout(scan(), DEFAULT_PROMPT_DISPATCH_TIMEOUT_MS, "Parent wake history")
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

/** Whether a notice comes before the first step here, so that the step it may have arrived in is on an older page. */
function startsAfterRunningStep(messages: readonly ParentWakeSessionMessage[]): boolean {
  const firstStep = messages.findIndex((row) => (row.info?.role ?? row.role) === "assistant")
  return messages.slice(0, firstStep < 0 ? undefined : firstStep).some((row) => row.parts?.some((part) => part.metadata?.omoParentWake !== undefined))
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

/** Keeps what wake decisions read. Tool input and output, attachments, diffs and signatures are nearly all of a long session. */
function normalizeHistoryRow({ info, parts, ...row }: WireHistoryRow): ParentWakeSessionMessage {
  const { system: _system, tools: _tools, summary, ...kept } = info as Record<string, unknown> ?? {}
  return { ...row, ...(info && { info: { ...kept, ...(typeof summary === "boolean" && { summary }) } }), parts: parts?.map(normalizeHistoryPart) }
}

function normalizeHistoryPart({ time, metadata, synthetic, state, url: _url, source: _source, ...part }: NonNullable<WireHistoryRow["parts"]>[number] &
  { readonly url?: unknown; readonly source?: unknown }): HistoryPart {
  const tool = state as (typeof state & { readonly metadata?: { readonly interrupted?: unknown } }) | undefined
  return { ...part,
    ...(time != null && { time }), ...(synthetic != null && { synthetic }),
    ...(metadata != null && part.type !== "tool" && part.type !== "reasoning" && { metadata }),
    ...(part.type === "tool" && metadata?.providerExecuted === true && { metadata: { providerExecuted: true } }),
    ...(tool && { state: {
      ...(tool.status !== undefined && { status: tool.status }), ...(tool.error !== undefined && { error: tool.error }),
      ...(tool.time !== undefined && { time: tool.time }), ...(tool.metadata?.interrupted === true && { metadata: { interrupted: true } }),
    } }) }
}
