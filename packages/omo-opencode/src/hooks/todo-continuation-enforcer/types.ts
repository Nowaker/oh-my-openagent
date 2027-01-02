import type { BackgroundManager } from "../../features/background-agent"
import type { ToolPermission } from "../../features/hook-message-injector"
import type { ReserveOwnerWork } from "../../features/running-jobs/owner-idle"

export interface TodoContinuationEnforcerOptions {
  extraInstructions?: string
  backgroundManager?: BackgroundManager
  skipAgents?: string[]
  isContinuationStopped?: (sessionID: string) => boolean
  reserveOwnerWork?: ReserveOwnerWork
}

export type TransferCountdownOwnerWork = () => {
  readonly hold: Disposable
  readonly reserveDispatch: ReserveOwnerWork
} | undefined

export interface TodoContinuationEnforcer {
  handler: (input: { event: { type: string; properties?: unknown } }) => Promise<void>
  markRecovering: (sessionID: string) => void
  markRecoveryComplete: (sessionID: string) => void
  cancelAllCountdowns: () => void
  dispose: () => void
}

export interface Todo {
  content: string
  status: string
  priority: string
  id?: string
}

export interface SessionState {
  continuationGeneration?: string
  countdownTimer?: ReturnType<typeof setTimeout>
  countdownInterval?: ReturnType<typeof setInterval>
  countdownOwnerWork?: Disposable
  isRecovering?: boolean
  wasCancelled?: boolean
  tokenLimitDetected?: boolean
  unrecoverableErrorDetected?: boolean
  countdownStartedAt?: number
  abortDetectedAt?: number
  lastIncompleteCount?: number
  lastInjectedAt?: number
  awaitingPostInjectionProgressCheck?: boolean
  continuationResponseObserved?: boolean
  continuationBlockReason?: "directive-response" | "user-interruption"
  pendingUserMessageID?: string
  inFlight?: boolean
  stagnationCount: number
  consecutiveFailures: number
  allTodosCompletedAt?: number
  /** Set while an idle session waits for a background result to be settled, to be asked again. Calling it ends the wait. */
  stopAwaitingWake?: () => void
  /** Goes up when the reminder is no longer wanted, so that one whose countdown has ended can tell before it is sent. */
  withdrawCount?: number
  recentCompactionAt?: number
  recentCompactionEpoch?: number
  acknowledgedCompactionEpoch?: number
}

export interface MessageInfo {
  id?: string
  role?: string
  error?: { name?: string; data?: unknown }
  finish?: unknown
  ended?: unknown
  summary?: unknown
  agent?: string
  model?: { providerID: string; modelID: string; variant?: string }
  providerID?: string
  modelID?: string
  variant?: string
  tools?: Record<string, ToolPermission>
}

export interface MessageWithInfo {
  info?: MessageInfo
  parts?: Array<{ type?: string; text?: string; synthetic?: boolean }>
}

export interface ResolvedMessageInfo {
  agent?: string
  model?: { providerID: string; modelID: string; variant?: string }
  tools?: Record<string, ToolPermission>
}

export interface ResolveLatestMessageInfoResult {
  resolvedInfo?: ResolvedMessageInfo
  encounteredCompaction: boolean
  latestMessageWasCompaction: boolean
}
