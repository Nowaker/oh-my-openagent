import { noticeField } from "@oh-my-opencode/utils/background-notice"
import { OLD_RESULTS_LIST_LINE, OLD_RESULTS_STATUS } from "./background-task-notification-template"
import { identifyRunWakePart, isShownToModel, isTextAsSent, shownNotice, storedNotice, terminalRunIDs } from "./parent-wake-run-notice"
import type { ParentWakeHistory, ParentWakeSessionMessage } from "./parent-wake-session-message"

/**
 * Where a result stored in its parent stands. "visible": the parent's next request contains it. "read": a compaction cut
 * it away after a reply had seen it. "listed": the list that named it again was cut away too, and it is named only once.
 * "unseen": nothing shows that the parent read it. "unknown": the history could not be read in full.
 */
export type OldResultStanding = "visible" | "read" | "listed" | "unseen" | "unknown"

type Compaction = { readonly at: number; readonly keptFrom: number }

const role = (row: ParentWakeSessionMessage) => row.info?.role ?? row.role
const idOf = (row: ParentWakeSessionMessage) => row.info?.id ?? row.id
const failed = (row: ParentWakeSessionMessage) => (row.info?.error ?? row.error) != null

/** OpenCode's own cut (`compactionCut` in its message-v2.ts): from the kept tail on, or from the compaction without one. */
function completedCompactions(messages: readonly ParentWakeSessionMessage[]): Compaction[] {
  const summarized = new Set(messages.flatMap((row) =>
    role(row) === "assistant" && row.info?.summary === true && row.info.finish && !failed(row) ? [row.info.parentID] : []))
  return messages.flatMap((row, at) => {
    const part = role(row) === "user" && summarized.has(idOf(row)) ? row.parts?.find(({ type }) => type === "compaction") : undefined
    if (!part) return []
    // A tail older than this history keeps all of it.
    return [{ at, keptFrom: part.tail_start_id ? Math.max(0, messages.findIndex((item) => idOf(item) === part.tail_start_id)) : at }]
  })
}

/** The index of the last message that asked for a compaction which finished; -1 without one. */
export function lastCompactionIndex(messages: readonly ParentWakeSessionMessage[]): number {
  return completedCompactions(messages).at(-1)?.at ?? -1
}

function wasRead(messages: readonly ParentWakeSessionMessage[], notice: number, compactions: readonly Compaction[]): boolean {
  const storedAt = messages[notice]?.info?.time?.created
  const cut = compactions.find(({ at, keptFrom }) => at > notice && keptFrom > notice)
  return typeof storedAt === "number" && messages.slice(notice + 1, cut?.at).some((row) => {
    const { created, completed } = row.info?.time ?? {}
    return role(row) === "assistant" && row.info?.summary !== true && !failed(row) && typeof completed === "number" &&
      typeof created === "number" && created > storedAt
  })
}

/**
 * Where any other stored notice stands, found by the key it was sent with: a lost background job, for example. The key of
 * a reminder sent in a batch is on an ignored part, which the batch's visible list has to name.
 */
export function oldNoticeStanding(key: string, notice: string, { messages, complete }: ParentWakeHistory): Exclude<OldResultStanding, "listed"> {
  if (!complete) return "unknown"
  const stored = messages.flatMap((row, index) =>
    role(row) === "user" && row.parts?.some((part) => part.metadata?.omoParentWake === key && isShownToModel(part, row.parts ?? [], notice)) ? [index] : [])
  return standingOf(stored, messages)
}

function standingOf(stored: readonly number[], messages: readonly ParentWakeSessionMessage[]): "visible" | "read" | "unseen" {
  const compactions = completedCompactions(messages)
  const visibleFrom = compactions.at(-1)?.keptFrom ?? 0
  if (stored.some((index) => index >= visibleFrom)) return "visible"
  return stored.some((index) => wasRead(messages, index, compactions)) ? "read" : "unseen"
}

/** `sent` is the notice as it was sent: a stored text whose quoted tag was moved no longer hashes to its own key. */
export function oldResultStanding(sessionID: string, runID: string, { messages, complete }: ParentWakeHistory, sent: string): OldResultStanding {
  if (!complete) return "unknown"
  const original = identifyRunWakePart(sessionID, sent)
  const notices = messages.flatMap((row, index) => role(row) !== "user" ? [] : (row.parts ?? []).flatMap((part) => {
    if (part.type !== "text" || !part.text || part.ignored) return []
    const text = storedNotice(part)
    const key = part.metadata?.omoParentWake
    return terminalRunIDs(text).includes(runID) && (key === identifyRunWakePart(sessionID, text).key || (key === original.key && isTextAsSent(shownNotice(text), original.text))) ? [{ index, text }] : []
  }))
  const standing = standingOf(notices.map(({ index }) => index), messages)
  if (standing !== "unseen") return standing
  return notices.some(({ text }) => noticeField(text, "status") === OLD_RESULTS_STATUS || text.includes(OLD_RESULTS_LIST_LINE)) ? "listed" : "unseen"
}
