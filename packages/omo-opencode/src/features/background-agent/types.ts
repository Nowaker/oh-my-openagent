import type { FallbackEntry } from "../../shared/model-requirements"
import type { DelegatedModelConfig } from "../../shared/model-resolution-types"
import type { SessionPermissionRule } from "../../shared/question-denied-session-permission"
import type { EarlierMessages } from "./session-stopped-on-error"

export type BackgroundTaskWake = "each" | "none"
/** What a person chose for a task's result: a turn, or none, also when the task fails. */
export type BackgroundTaskResultWake = "turn" | "queue"

export type BackgroundTaskStatus = "pending" | "running" | "completed" | "error" | "cancelled" | "interrupt"

/** One model's look at files for `look_at`, asked beside the other models of the same call, which report together. */
export interface MediaAnalysis {
  /** The model it was sent to, as `provider/model variant`. */
  readonly asked: string
  /** How many models the call named. */
  readonly of: number
  /** The ones that could not be asked, each with its reason. */
  readonly missing: readonly string[]
}

export type PromptFilePart = { readonly type: "file"; readonly mime: string; readonly url: string; readonly filename: string }

export interface ToolCallWindow {
  lastSignature: string
  consecutiveCount: number
  threshold: number
}

export interface TaskProgress {
  toolCalls: number
  lastTool?: string
  toolCallWindow?: ToolCallWindow
  countedToolPartIDs?: Set<string>
  lastUpdate: Date
  lastMessage?: string
  lastMessageAt?: Date
}

export type BackgroundTaskAttemptStatus = BackgroundTaskStatus

export interface BackgroundTaskAttempt {
  attemptId: string
  runId?: string
  attemptNumber: number
  sessionId?: string
  providerId?: string
  modelId?: string
  variant?: string
  status: BackgroundTaskAttemptStatus
  error?: string
  startedAt?: Date
  completedAt?: Date
}

export interface BackgroundTask {
  id: string
  /** One user run of this task, shared by all of its fallback attempts. */
  runId?: string
  sessionId?: string
  rootSessionId?: string
  parentSessionId: string
  parentMessageId: string
  teamRunId?: string
  description: string
  prompt: string
  originalPrompt?: string
  agent: string
  spawnDepth?: number
  status: BackgroundTaskStatus
  queuedAt?: Date
  pendingResume?: object
  /** Where the child last ran, while a continuation that was given another route has not started: the next one goes from here. */
  lastRoute?: Pick<BackgroundTask, "model" | "fallbackChain" | "concurrencyGroup">
  startedAt?: Date
  completedAt?: Date
  result?: string
  error?: string
  progress?: TaskProgress
  parentModel?: { providerID: string; modelID: string }
  model?: DelegatedModelConfig
  /** Fallback chain for runtime retry on model errors */
  fallbackChain?: FallbackEntry[]
  /** Number of fallback retry attempts made */
  attemptCount?: number
  /** Active concurrency slot key */
  concurrencyKey?: string
  /** Persistent key for re-acquiring concurrency on resume */
  concurrencyGroup?: string
  /** Parent session's agent name for notification */
  parentAgent?: string
  /** Parent session's tool restrictions for notification prompts */
  parentTools?: Record<string, boolean>
  skillContent?: string
  sessionPermission?: SessionPermissionRule[]
  /** Omitted wakes when no sibling is active; each always requests a wake; none leaves a notice for the next turn. */
  wake?: BackgroundTaskWake
  /** The person's choice for the current run's result, over `wake`. */
  resultWake?: BackgroundTaskResultWake
  /** A person ended the current run, from the list of background items or in the child's own session. */
  stoppedByPerson?: true
  /** A fan-out group whose members report together once all of them have finished. */
  groupId?: string
  /** Set for a look of `look_at`: it has slots of its own, tells the parent of nothing but its end, and is reported whole. */
  analysis?: MediaAnalysis
  /** A fork child: when its copy of the parent finished. Only messages created from then on are the child's own. */
  ownMessagesSince?: number
  /** A resumed task: when its current run started. Output written before then is an earlier run's, not this one's. */
  runOutputSince?: number
  /** What a resumed task's session held before its current run was prompted; that run's messages are the others. */
  earlierMessages?: EarlierMessages
  /** The prompts the child answered in the current run, by message id; its notice carries only the last answer. */
  answeredPrompts?: Set<string>
  /** Marks if the task was launched from an unstable agent/category */
  isUnstableAgent?: boolean
  /** Category used for this task (e.g., 'quick', 'visual-engineering') */
  category?: string
  /** Directory the child session is created and prompted in; defaults to the parent session directory */
  cwd?: string
  onSessionCreated?: (sessionId: string) => void | Promise<void>
  /** Pending retry notification details for the next spawned retry session */
  retryNotification?: {
    previousSessionID?: string
    failedModel?: string
    failedError?: string
    nextModel: string
  }

  /** Structured attempt history for retry observability */
  attempts?: BackgroundTaskAttempt[]
  /** ID of the currently active attempt */
  currentAttemptID?: string

  /** Last message count for stability detection */
  lastMsgCount?: number
  /** Number of consecutive polls with stable message count */
  stablePolls?: number
  /** Number of consecutive polls where session was missing from status map */
  consecutiveMissedPolls?: number
  /** Number of consecutive idle polls where the session still ended on an errored assistant turn */
  consecutiveErroredIdlePolls?: number
  /**
   * Consecutive idle polls on which `unansweredPromptID` still waited: a prompt after the child's last turn that was
   * unanswered, or a last step the engine goes on from (tool-calls) that nothing followed
   */
  unansweredPromptIdlePolls?: number
  /** The newest prompt after the child's last turn that the engine has not started, or `step:<id>` of such a step */
  unansweredPromptID?: string
  /** Why the child is paused, while `pausedAt` is set. */
  pauseReason?: string
  /** Consecutive polls on which `answerID` was the child's answer while todos were open and nothing was to prompt it */
  openTodosWait?: { readonly answerID: string; readonly polls: number }
  /** What the notice says of the todos that were still open when the current run was completed without them. */
  openTodosNote?: string
  /** Set while a cancelled task's child has not stopped: its abort is under way or repeated, or was given up. */
  childAbort?: "open" | "given up"
  /** The `at` of the child's pause the parent was told about; cleared once the pause is gone. */
  pausedAt?: number
  /** The `pausedAt` of a pause that is gone while the child has not been seen running since; the parent is not told yet. */
  unpausedFrom?: number
  /** The `at` of a passing pause (`isPassingPause`) the child has not been seen running since; the parent is not told of it. */
  passedPause?: number
  /** Since when the child's step keeps failing, over all tries in a row, and whether the parent was told. */
  failedStepWait?: { readonly since: number; told: boolean }
}

export interface BackgroundTaskSnapshot {
  readonly title: string
  readonly status: BackgroundTaskStatus
  readonly toolCalls: number | null
  readonly lastTool: string | null
  readonly agent: string
}

export interface LaunchInput {
  description: string
  prompt: string
  agent: string
  parentSessionId: string
  parentMessageId: string
  teamRunId?: string
  suppressTmuxSpawn?: boolean
  parentModel?: { providerID: string; modelID: string }
  parentAgent?: string
  parentTools?: Record<string, boolean>
  model?: DelegatedModelConfig
  /** The provider `model` had before it followed the parent onto a loaner tier; absent when somebody chose the one it has. */
  followedFrom?: string
  /** The call names exactly this model and provider, so it stays there wherever its parent goes while it waits. */
  keepModel?: true
  /** Fallback chain for runtime retry on model errors */
  fallbackChain?: FallbackEntry[]
  isUnstableAgent?: boolean
  skills?: string[]
  skillContent?: string
  category?: string
  /** The provider of a model that the call named, by its pin or exactly: it must not be swapped. */
  providerPin?: string
  sessionPermission?: SessionPermissionRule[]
  /** Directory the child session is created and prompted in; defaults to the parent session directory */
  cwd?: string
  onSessionCreated?: (sessionId: string) => void | Promise<void>
  /** User tool overrides (ask/allow/deny) from category or agent config. Merged into launchTools before hardcoded restrictions. */
  userPermission?: Record<string, "ask" | "allow" | "deny">
  wake?: BackgroundTaskWake
  groupId?: string
  analysis?: MediaAnalysis
  /** Files sent with the prompt. */
  fileParts?: readonly PromptFilePart[]
  /** Pending while the launching call waits for the task, which is no background work until then. */
  waitedFor?: Promise<void>
  /** Create the child as a copy of the parent session (`task(subagent_type: "fork")`) instead of an empty one. */
  forkFromParent?: boolean
}

export interface ResumeInput {
  sessionId: string
  prompt: string
  parentSessionId: string
  parentMessageId: string
  parentModel?: { providerID: string; modelID: string }
  parentAgent?: string
  parentTools?: Record<string, boolean>
  wake?: BackgroundTaskWake
  /**
   * Where this run and its fallbacks go under a parent on `parent`; without a model the child keeps its own. Asked once the
   * continuation is accepted, and again when it starts if it had to wait for a slot and its parent runs elsewhere by then.
   */
  readonly place?: (
    child: Pick<BackgroundTask, "agent" | "category" | "model" | "fallbackChain">,
    parent: ResumeInput["parentModel"],
  ) => Promise<Pick<BackgroundTask, "model" | "fallbackChain"> | undefined>
  readonly offerHandoff?: (reserve: () => import("./resume-handoff").ResumeHandoff | undefined) => void
}
