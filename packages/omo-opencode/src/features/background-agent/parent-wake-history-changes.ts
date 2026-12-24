import { resolveMessageEventSessionID, resolveSessionEventID } from "../../shared/event-session-id"
import { isRecord } from "../../shared/record-type-guard"

/**
 * The longest a timer check goes without reading the parent's history. Another process can write to the parent without
 * this one seeing an event; this bounds how late that is noticed.
 */
const FULL_READ_MS = 10 * 60_000

/**
 * Counts, per parent session, the events after which a wake decision could come out differently: a message arrived, a
 * turn ended, a stored row was edited or removed, or an undo was made or taken back. The steps of a running turn do not
 * count, since nothing settles or is sent on them and a working parent stores several a minute.
 */
export class ParentHistoryChanges {
  private readonly revisions = new Map<string, number>()
  /** The assistant message each parent is writing. An update to any other stored message is an edit. */
  private readonly replying = new Map<string, string>()
  /** Where each parent's pending undo cuts its history, as last seen; "" without one. */
  private readonly undoneFrom = new Map<string, string>()

  /** The parent's current revision; from here on its events are counted. Take it before reading the history. */
  watch(sessionID: string): number {
    const revision = this.revisions.get(sessionID) ?? 0
    this.revisions.set(sessionID, revision)
    return revision
  }

  revision(sessionID: string): number | undefined {
    return this.revisions.get(sessionID)
  }

  record(event: { readonly type: string; readonly properties?: unknown }): void {
    const sessionID = event.type.startsWith("session.")
      ? resolveSessionEventID(event.properties)
      : resolveMessageEventSessionID(event.properties)
    const revision = sessionID === undefined ? undefined : this.revisions.get(sessionID)
    if (sessionID === undefined || revision === undefined) return
    if (event.type === "session.deleted") {
      this.revisions.delete(sessionID)
      this.replying.delete(sessionID)
      this.undoneFrom.delete(sessionID)
      return
    }
    if (this.changesHistory(event.type, sessionID, isRecord(event.properties) ? event.properties : {})) {
      this.revisions.set(sessionID, revision + 1)
    }
  }

  private changesHistory(type: string, sessionID: string, properties: Record<string, unknown>): boolean {
    switch (type) {
      case "session.idle":
      case "session.error":
        this.replying.delete(sessionID)
        return true
      case "session.updated": {
        const revert = isRecord(properties.info) && isRecord(properties.info.revert) ? properties.info.revert : undefined
        const undoneFrom = revert ? `${revert.messageID} ${revert.partID ?? ""}` : ""
        // The first update counts too: an undo pending since before the watch may have been taken back by it.
        const changed = this.undoneFrom.get(sessionID) !== undoneFrom
        this.undoneFrom.set(sessionID, undoneFrom)
        return changed
      }
      case "message.removed":
      case "message.part.removed":
        return true
      case "message.updated": {
        const info = isRecord(properties.info) ? properties.info : {}
        if (info.role !== "assistant" || typeof info.id !== "string") return true
        if (!isRecord(info.time) || typeof info.time.completed !== "number") {
          this.replying.set(sessionID, info.id)
          return false
        }
        return this.replying.get(sessionID) !== info.id || info.error != null ||
          (info.finish !== "tool-calls" && info.finish !== "tool_calls")
      }
      case "message.part.updated": {
        const messageID = isRecord(properties.part) ? properties.part.messageID : undefined
        return typeof messageID === "string" && this.replying.get(sessionID) !== messageID
      }
      default:
        return false
    }
  }
}

/**
 * Lets a timer check skip its history read while the read would find what the last complete one found. It keeps no
 * rows: every check that can settle or send something still reads the history itself.
 */
export class UnchangedHistory {
  private readonly checks = new Map<string, { readonly revision: number; readonly state: string; readonly readAgainAt: number }>()

  constructor(private readonly changes: ParentHistoryChanges, private readonly random: () => number = Math.random) {}

  /** Call before the read, and pass the result to `checked`, so a change during the read counts as a later one. */
  beforeRead(sessionID: string): number {
    return this.changes.watch(sessionID)
  }

  /**
   * Notes a complete read that left nothing to do. `state` is what the check depends on besides the history, and
   * `retryAt` a time at which its answer changes by itself.
   */
  checked(sessionID: string, revision: number, state: string, retryAt = Infinity): void {
    // Between 5 and 10 minutes, so processes started together do not all read in the same second.
    const readAgainAt = Date.now() + FULL_READ_MS * (1 - this.random() / 2)
    this.checks.set(sessionID, { revision, state, readAgainAt: Math.min(readAgainAt, retryAt) })
  }

  isUnchanged(sessionID: string, state: string): boolean {
    const last = this.checks.get(sessionID)
    return last !== undefined && last.state === state && last.revision === this.changes.revision(sessionID) &&
      Date.now() < last.readAgainAt
  }
}
