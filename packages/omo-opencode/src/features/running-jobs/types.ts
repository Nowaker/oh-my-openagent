export type RunningJobKind = "task" | "monitor" | "bash" | "wake"

export type ParentWakeReceipt = {
  readonly notice: string
  readonly part: { readonly key: string; readonly text: string }
  readonly shouldReply: boolean
  readonly admitOnly?: true
  readonly dispatchedAt: number
  /** When OpenCode had answered the sending, so the notice was stored by then. Absent when that was not seen. */
  readonly storedBy?: number
  /** OpenCode did not confirm the sending, and no read has found the notice: it may never have been stored. */
  readonly neverSeen?: true
}

/** One unfinished job of a session, as the ledger records it: enough to tell the session what was lost and how to resume it. */
export interface RunningJob {
  readonly kind: RunningJobKind
  readonly id: string
  /** The session the job reports to. */
  readonly sessionId: string
  readonly description: string
  readonly startedAt: string
  /** A task's child session, which keeps everything the task did. */
  readonly childSessionId?: string
  readonly agent?: string
  /** A task that never started has no child session; its prompt is what re-runs it. */
  readonly prompt?: string
  readonly command?: string
  readonly timeoutMs?: number
  readonly outputPath?: string
  /** A wake's notices, which a later process delivers again when this one ended before the session read them. */
  readonly notifications?: readonly string[]
  readonly receipts?: readonly ParentWakeReceipt[]
}
