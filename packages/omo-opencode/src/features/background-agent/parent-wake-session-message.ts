import type { PendingParentWake } from "./parent-wake-dedupe"

export type ParentWakeHistory = {
  readonly messages: readonly ParentWakeSessionMessage[]
  readonly complete: boolean
  /** The held receipts the read was made for. One added while it ran may be stored further back, and waits for its own. */
  readonly receipts?: ReadonlySet<PendingParentWake>
  /** The read reached the first message. */
  readonly fromStart?: boolean
  /** The keys of parts that were sent and are not in here, although older rows were not read. */
  readonly unproven?: ReadonlySet<string>
  /** The notices of the pending wake the read was made for. One queued while it ran may be stored further back. */
  readonly notices?: ReadonlySet<string>
  /** Those of them for which a reminder may be stored further back: `complete` is not enough to send one. */
  readonly reminderUnproven?: ReadonlySet<string>
}

export function isOnlyUnreadWake(history: readonly ParentWakeSessionMessage[], messageID: string): boolean {
  const lastAssistant = history.findLastIndex((row) => (row.info?.role ?? row.role) === "assistant")
  if (lastAssistant < 0) return false
  const users = history.slice(lastAssistant + 1).filter((row) => (row.info?.role ?? row.role) === "user")
  return users.length === 1 && (users[0]?.info?.id ?? users[0]?.id) === messageID
}

export type ParentWakeSessionMessage = {
  readonly info?: {
    readonly id?: string
    readonly parentID?: string
    readonly role?: string
    readonly finish?: string
    readonly error?: unknown
    readonly summary?: unknown
    /** Set by OpenCode when a person ended the turn at this step. */
    readonly ended?: unknown
    readonly time?: {
      readonly created?: unknown
      readonly updated?: unknown
      readonly completed?: unknown
      readonly start?: unknown
      readonly end?: unknown
    }
  }
  readonly id?: string
  readonly role?: string
  readonly finish?: string
  readonly error?: unknown
  readonly time?: {
    readonly created?: unknown
    readonly updated?: unknown
    readonly completed?: unknown
    readonly start?: unknown
    readonly end?: unknown
  }
  readonly parts?: readonly {
    readonly id?: string
    readonly type?: string
    readonly text?: string
    readonly synthetic?: boolean
    readonly ignored?: boolean | null
    readonly metadata?: Readonly<Record<string, unknown>>
    readonly content?: unknown
    /** On a compaction part: the first message the compaction kept for the model. */
    readonly tail_start_id?: string | null
    /** On a compaction part: OpenCode compacted by itself, in the middle of a turn or before one. */
    readonly auto?: unknown
    readonly time?: {
      readonly created?: unknown
      readonly updated?: unknown
      readonly completed?: unknown
      readonly start?: unknown
      readonly end?: unknown
    }
    readonly state?: {
      readonly status?: unknown
      readonly error?: unknown
      readonly time?: {
        readonly created?: unknown
        readonly updated?: unknown
        readonly completed?: unknown
        readonly start?: unknown
        readonly end?: unknown
      }
    }
  }[]
}
