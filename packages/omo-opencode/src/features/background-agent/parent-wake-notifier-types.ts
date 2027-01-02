import type { PromptDispatchClient, PromptMessagesQuery } from "@oh-my-opencode/utils/prompt-async-gate/types"
import type { ReserveOwnerWork } from "../running-jobs/owner-idle"
import type { ParentWakePromptContext } from "./parent-wake-dedupe"
import type { NoticeSightings } from "./notice-sightings"
import type { ParentHistoryChanges } from "./parent-wake-history-changes"

type ParentWakePromptBody = ParentWakePromptContext & {
  readonly messageID?: string
  readonly noReply?: boolean
  readonly parts: { readonly id?: string; readonly type: "text"; readonly text: string; readonly metadata?: Readonly<Record<string, unknown>> }[]
}

type ParentWakePromptAsyncInput = {
  readonly path: { readonly id: string }
  readonly body: ParentWakePromptBody
  readonly query: { readonly directory: string }
}

export type ParentWakeNotifierClient = PromptDispatchClient & {
  readonly session: NonNullable<PromptDispatchClient["session"]> & {
    readonly messages: (input: {
      readonly path: { readonly id: string }
      readonly query: PromptMessagesQuery
    }) => Promise<unknown>
    readonly promptAsync: (input: ParentWakePromptAsyncInput) => Promise<unknown>
    readonly get?: (input: {
      readonly path: { readonly id: string }
      readonly query: { readonly directory: string }
      readonly signal?: AbortSignal
    }) => Promise<unknown>
  }
}

export type ParentWakeNotifierDeps = {
  readonly client: ParentWakeNotifierClient
  readonly directory: string
  readonly enqueueNotificationForParent: (
    parentSessionID: string | undefined,
    operation: () => Promise<void>,
  ) => Promise<void>
  readonly onPendingWakeRequeued?: (sessionID: string) => void
  readonly onScheduledFlushSettled?: (sessionID: string) => void
  /** A wake, a receipt or a preparation of this session is gone, settled or about to be queued again. */
  readonly onWakeGone?: (sessionID: string) => void
  readonly reserveOwnerWork?: ReserveOwnerWork
  /** Whether a notice that still waits for its parent no longer holds; it is dropped instead of sent. */
  readonly isOutdatedNotice?: (notice: string) => boolean
  /** Lets receipt timers skip the read of a history that has not changed; without it every check reads. */
  readonly historyChanges?: ParentHistoryChanges
  /** Nothing here follows these notices any more: they are stored and start no turn, or an undo took them back. */
  readonly onLetGo?: (sessionID: string, notices: readonly string[]) => void
  readonly onTakenBack?: (sessionID: string, notices: readonly string[]) => void
  /** Shared with run recovery, which decides on the same notices. */
  readonly sightings?: NoticeSightings
}

export type ParentWakeNotifierOptions = {
  readonly pendingRetryMs: number
  readonly acceptedMessageSkewMs: number
  readonly toolCallDeferMaxMs: number
  readonly failureRequeueWindowMs: number
  /**
   * If the latest message in the parent session is a `user` message added
   * within this window, the parent-wake injection is deferred. Prevents the
   * race where a parent-wake `dispatchInternalPrompt` collides with a fresh
   * user prompt, which on macOS/Electron has triggered native SIGABRT crashes
   * inside OpenCode's `@parcel/watcher` TSFN callback path. See issue #4120.
   */
  readonly userMessageInProgressWindowMs: number
  readonly parentSessionActivityInProgressWindowMs?: number
  /** How long a wake for a busy parent waits before it is stored in the running turn anyway (default 60000). */
  readonly busyParentWakeDelayMs?: number
}
