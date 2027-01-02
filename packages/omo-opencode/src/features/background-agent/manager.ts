import { join } from "node:path"
import type { PluginInput } from "@opencode-ai/plugin"
import type { BackgroundTaskConfig, TmuxConfig } from "../../config/schema"
import type { ModelFallbackControllerAccessor } from "../../hooks/model-fallback"
import { forgetPersonStop, notePersonStop } from "../../hooks/shared/last-turn-messages"
import { dispatchInternalPrompt, hasPendingInternalPrompt, type InternalPromptDispatchArgs, type PromptAsyncGateResult } from "../../hooks/shared/prompt-async-gate"
import { withTimeout } from "../../hooks/ralph-loop/with-timeout"
import { isSessionActive as isOpenCodeSessionActive } from "../../hooks/shared/session-idle-settle"
import { resolveDispatchClient } from "../../shared/live-server-route"
import {
  createInternalAgentTextPart,
  getAgentToolRestrictions,
  createNoticeTextPart,
  hasInternalInitiatorMarker,
  isAmbiguousPostDispatchPromptFailure,
  log,
  messagesInDirectory,
  normalizePromptTools,
  normalizeSDKResponse,
  resolveInheritedPromptTools,
} from "../../shared"
import {
  clearDelegatedChildSessionBootstrap,
  registerDelegatedChildSessionBootstrap,
} from "../../shared/delegated-child-session-bootstrap"
import { resolveMessageEventSessionID, resolveSessionEventID } from "../../shared/event-session-id"
import { hasMoreFallbacks, shouldRetryError } from "../../shared/model-error-classifier"
import { createPromptOrigin, promptOriginDispatchOptions } from "../../shared/prompt-origin"
import {
  awaitLateRuntimeFallbackRecoveryDecision,
  awaitRuntimeFallbackRecoveryDecision,
  hasRuntimeFallbackRecoveryOwner,
} from "../../shared/runtime-fallback-recovery"
import { SessionCategoryRegistry } from "../../shared/session-category-registry"
import { setParent } from "../../shared/session-model-state"
import { applySessionPromptParams } from "../../shared/session-prompt-params-helpers"
import { getSessionTools, setSessionTools } from "../../shared/session-tools-store"
import { releaseDelegatedSessionRuntime } from "../../shared/delegated-session-runtime"
import {
  clearSessionAgent,
  setSessionAgent,
  subagentSessions,
  syncSubagentSessions,
  updateSessionAgent,
} from "../claude-code-session-state"
import { MESSAGE_STORAGE } from "../hook-message-injector"
import { getTaskToastManager } from "../task-toast-manager"
import { abortWithTimeout } from "./abort-with-timeout"
import {
  bindAttemptSession,
  changePendingModel,
  ensureCurrentAttempt,
  finalizeAttempt,
  findAttemptBySession,
  forgetFailedStepWait,
  getCurrentAttempt,
  startAttempt,
} from "./attempt-lifecycle"
import { readTaskNotificationResult } from "./task-notification-result"
import { buildBackgroundTaskNotificationText, openTodosNote, type BackgroundTaskNotificationInput, type OpenSiblings } from "./background-task-notification-template"
import { TaskGroupCollector } from "./task-group-collector"
import { writeBackgroundTaskMarker } from "./background-task-marker"
import {
  findNearestMessageExcludingCompaction,
  resolvePromptContextFromSessionMessages,
} from "./compaction-aware-message-resolver"
import { ConcurrencyManager } from "./concurrency"
import { GIVEN_UP_RUN_KEPT_MS, POLLING_INTERVAL_MS, type QueueItem, RUN_ADOPTION_START_DELAY_MS, TASK_CLEANUP_DELAY_MS, TASK_TTL_MS } from "./constants"
import { readDirectChildPrompt } from "./direct-child-turn"
import { formatDuration } from "./duration-formatter"
import { childNotice, childPausedNotice, childResumedNotice, FAILED_STEP_QUIET_MS, isFinalPause, isPassingPause, notResumedError, OUTCOME_UNKNOWN_ERROR, readStoredPark, UNSENDABLE_ERROR, readChildPause } from "./child-pause"
import {
  extractErrorMessage,
  extractErrorName,
  extractErrorStatusCode,
  getSessionErrorMessage,
  isAbortedSessionError,
  isRecord,
  isTerminalSessionError,
} from "./error-classifier"
import { isEmptyNoProgressAssistantTurnInfo } from "./empty-assistant-turn"
import { tryFallbackRetry } from "./fallback-retry-handler"
import { messageUpdatedInfoHasParentWakeOutput } from "./message-updated-parent-wake-output"
import {
  type CircuitBreakerSettings,
  detectRepetitiveToolUse,
  recordToolCall,
  resolveCircuitBreakerSettings,
} from "./loop-detector"
import { NoticeSightings } from "./notice-sightings"
import { ParentHistoryChanges } from "./parent-wake-history-changes"
import { terminalRunIDs } from "./parent-wake-run-notice"
import { endedItem, resultStartsTurn, runningItem, type BackgroundItem } from "./background-items"
import { TaskResultTracker } from "./task-result-tracker"
import { movedParent, placeWaitingChild } from "./waiting-child-placement"
import { ParentWakeNotifier, type ParentWakePromptContext, type UndeliveredParentWake } from "./parent-wake-notifier"
import { isFailureParentWake, type PendingParentWake } from "./parent-wake-dedupe"
import { registerManagerForCleanup, unregisterManagerForCleanup } from "./process-cleanup"
import { removeTaskToastTracking } from "./remove-task-toast-tracking"
import { MIN_SESSION_GONE_POLLS, verifySessionExists as verifySessionStillExists } from "./session-existence"
import { createSilentChildWatch, type SilentChildObservation } from "./silent-child"
import { taskOutputSince } from "./task-output-since"
import { isAbortError } from "../../shared/is-abort-error"
import {
  type AssistantTurn,
  CHILD_HISTORY_WINDOW,
  earlierMessages,
  endedEarly,
  idleProgress,
  isCompaction,
  isOpenToolCall,
  isUnfinishedStep,
  lastAnswer,
  type LastTurn,
  messagesOfRun,
  MIN_ERRORED_IDLE_POLLS,
  readLastTurn,
  OPEN_TODOS_IDLE_POLLS,
  UNANSWERED_PROMPT_IDLE_POLLS,
} from "./session-stopped-on-error"
import { handleSessionIdleBackgroundEvent } from "./session-idle-event-handler"
import {
  hasOutputSignalFromPart,
  isInternalInitiatorTextPart,
  isMessagePartForSession,
  resolveMessagePartInfo,
  resolveSessionNextPartInfo,
  SESSION_NEXT_EVENT_PREFIX,
} from "./session-stream-activity"
import { isActiveSessionStatus, isTerminalSessionStatus } from "./session-status-classifier"
import { buildFallbackBody, FALLBACK_AGENT, isAgentNotFoundError } from "./spawner"
import { forkParentAsChildSession } from "./fork-child-session"
import { invokeTmuxSessionCreatedCallback } from "./spawner/tmux-callback-invoker"
import {
  createSubagentDepthLimitError,
  createSubagentDescendantLimitError,
  getMaxLiveDescendantsPerRoot,
  getMaxSubagentDepth,
  resolveSubagentSpawnContext,
  type SubagentSpawnContext,
} from "./subagent-spawn-limits"
import { TaskHistory } from "./task-history"
import { TaskRecovery } from "./task-recovery"
import { TaskRunRecovery } from "./task-run-recovery"
import { mayHaveRecordedJobs, openedSession } from "../running-jobs/ledger"
import type { TaskRunRecord } from "../running-jobs/task-run-store"
import { TaskRecoveryError } from "./task-recovery-store"
import { checkAndInterruptStaleTasks, pruneStaleTasksAndNotifications, type SessionStatusMap } from "./task-poller"
import { toBackgroundTaskSnapshots } from "./task-snapshot"
import {
  archiveBackgroundTask,
  forgetBackgroundTask,
  getRegisteredBackgroundTask,
  rememberBackgroundTask,
} from "./task-registry"
import type {
  BackgroundTask,
  BackgroundTaskAttempt,
  BackgroundTaskSnapshot,
  BackgroundTaskResultWake,
  BackgroundTaskWake,
  LaunchInput,
  ResumeInput,
} from "./types"

type OpencodeClient = PluginInput["client"]

/** How long the takeover of a foreground child may wait for the server before the call goes on without it. */
const ADOPTION_DEADLINE_MS = 5_000

type TaskNotice = {
  readonly task: BackgroundTask & { runId: string }
  readonly result: ReturnType<typeof readTaskNotificationResult> | undefined
  /** When the child ended, for this process: a Stop after that comes later than the result, however long its notice takes. */
  readonly arrivedAt: number
}

type ExternalTaskInput = {
  readonly taskId: string
  readonly sessionId: string
  readonly parentSessionId: string
  readonly description: string
  readonly agent?: string
  readonly parentAgent?: string
  readonly concurrencyKey?: string
  /** The model whose slot the child already holds, so none is acquired. It is the task's once this call succeeds. */
  readonly heldSlot?: string
  readonly startedAt?: Date
  readonly wake?: BackgroundTaskWake
  /** A foreground call's child, for which a restart needs the record that a launched one gets with its session. */
  readonly adopted?: true
}

type DirectChildTurn = {
  readonly messageID: string
  readonly startedAt: Date
  readonly previousRunId: string | undefined
  readonly prompt: DirectPrompt
  idleObserved?: boolean
}

/**
 * A prompt to a child that ended, or that it ended without answering. `waited` marks one its history showed waiting, and
 * `cutOff` one whose turn was given up, with its last step then.
 */
type DirectPrompt = { readonly created: number; readonly waited?: { readonly text?: string }; readonly cutOff?: { readonly at: number; readonly finished: boolean } }

/** Whether a step says that a turn given up at `cutOff` goes on: a later one, or that one once it finishes. Stored again as it was, it does not. */
function goesOnAfter(cutOff: NonNullable<DirectPrompt["cutOff"]>, step: Record<string, unknown>): boolean {
  const time = isRecord(step.time) ? step.time : {}
  if (typeof time.created !== "number" || time.created < cutOff.at) return false
  return time.created > cutOff.at || (!cutOff.finished && isFinishedStep(step) && !isAbortError(step.error))
}

function isFinishedStep(step: { readonly finish?: unknown; readonly time?: unknown }): boolean {
  return (step.finish ?? (isRecord(step.time) ? step.time.completed : undefined) ?? undefined) !== undefined
}

type ResumeTaskSnapshot = {
  run: Pick<
    BackgroundTask,
    "runId" | "runOutputSince" | "earlierMessages" | "wake" | "groupId" | "result" | "attempts" | "currentAttemptID" | "attemptCount" | "retryNotification"
  >
  prompt: string
  originalPrompt?: string
  queuedAt?: Date
  historyEntry?: import("./task-history").TaskHistoryEntry
  status: BackgroundTask["status"]
  completedAt?: Date
  error?: string
  startedAt?: Date
  progress?: BackgroundTask["progress"]
  parentSessionId: string
  parentMessageId: string
  parentModel?: BackgroundTask["parentModel"]
  parentAgent?: string
  parentTools?: Record<string, boolean>
  concurrencyKey?: string
  concurrencyGroup?: string
  model?: BackgroundTask["model"]
  fallbackChain?: BackgroundTask["fallbackChain"]
}

type ChildHistoryMessage = Parameters<typeof readLastTurn>[0][number] & {
  readonly info?: { readonly parentID?: string; readonly finish?: string; readonly time?: { readonly completed?: number } }
}

type ChildHistory = {
  readonly messages: readonly ChildHistoryMessage[]
  /** False when older messages may have been left out. */
  readonly complete: boolean
}

/** A last turn that ended on an error or after a step the engine goes on from, or a prompt after it still waiting. */
function isUnsettled(turn: LastTurn | undefined): boolean {
  return turn?.kind === "errored" || turn?.kind === "unfinished" || turn?.kind === "waiting"
}

/** A busy or paused child, or one a recovery took over, starts both of its idle waits over. */
function resetTurnWaits(task: BackgroundTask): void {
  task.consecutiveErroredIdlePolls = 0
  task.unansweredPromptIdlePolls = 0
  task.unansweredPromptID = undefined
}

/**
 * Settles an idle child's last turn, or "wait" while it is still within a wait. An error waits MIN_ERRORED_IDLE_POLLS
 * polls so OpenCode's and OMO's own retries go first. A prompt after the last turn that the engine has not started
 * waits UNANSWERED_PROMPT_IDLE_POLLS polls, counted on its own and started over by each newer prompt; after that the
 * turn behind it decides, because nothing is running it.
 */
function settleLastTurn(task: BackgroundTask, lastTurn: LastTurn | undefined): AssistantTurn | undefined | "wait" {
  if (lastTurn?.kind === "waiting" || lastTurn?.kind === "unfinished") {
    task.consecutiveErroredIdlePolls = 0
    // The prompt, or the unfinished step, the wait counts for; a newer one starts it over.
    const waitedFor = lastTurn.kind === "waiting" ? lastTurn.prompts[0]?.id : `step:${lastTurn.id ?? ""}`
    if (task.unansweredPromptID !== waitedFor) {
      task.unansweredPromptID = waitedFor
      task.unansweredPromptIdlePolls = 0
    }
    task.unansweredPromptIdlePolls = (task.unansweredPromptIdlePolls ?? 0) + 1
    if (task.unansweredPromptIdlePolls < UNANSWERED_PROMPT_IDLE_POLLS) return "wait"
    if (task.unansweredPromptIdlePolls === UNANSWERED_PROMPT_IDLE_POLLS) {
      log(
        lastTurn.kind === "waiting"
          ? "[background-agent] A prompt after the child's last turn was never started, its last turn decides:"
          : "[background-agent] The child stayed idle after a step the engine goes on from, it counts as answered:",
        { taskId: task.id, waitedFor, turn: lastTurn.kind === "waiting" ? lastTurn.behind?.kind : "answered" },
      )
    }
    return lastTurn.kind === "waiting" ? lastTurn.behind : { kind: "answered" }
  }
  task.unansweredPromptIdlePolls = 0
  task.unansweredPromptID = undefined
  if (lastTurn?.kind === "errored") {
    task.consecutiveErroredIdlePolls = (task.consecutiveErroredIdlePolls ?? 0) + 1
    return task.consecutiveErroredIdlePolls < MIN_ERRORED_IDLE_POLLS ? "wait" : lastTurn
  }
  task.consecutiveErroredIdlePolls = 0
  return lastTurn
}

const TERMINAL_BACKGROUND_TASK_STATUSES = new Set<BackgroundTask["status"]>([
  "completed",
  "error",
  "cancelled",
  "interrupt",
])

const PENDING_PARENT_WAKE_RETRY_MS = 1_000
const PENDING_PARENT_WAKE_DEBOUNCE_MS = 100
const PARENT_WAKE_ACCEPTED_MESSAGE_SKEW_MS = 5_000
const PARENT_WAKE_TOOL_CALL_DEFER_MAX_MS = 5_000
/**
 * Window during which a freshly-arrived user message in the parent session
 * causes a queued parent-wake to defer instead of dispatching. Mitigates the
 * macOS/Electron sidecar crash where parent-wake `promptAsync` collides with a
 * user prompt and trips `@parcel/watcher` TSFN callbacks into a torn-down JS
 * env. See issue #4120.
 */
const PARENT_WAKE_USER_MESSAGE_IN_PROGRESS_WINDOW_MS = 2_000
const PARENT_WAKE_SESSION_ACTIVITY_IN_PROGRESS_WINDOW_MS = PARENT_WAKE_TOOL_CALL_DEFER_MAX_MS

interface EventProperties {
  sessionID?: string
  info?: { id?: string; sessionID?: string; role?: unknown; error?: unknown; ended?: unknown; [key: string]: unknown }
  [key: string]: unknown
}

interface Event {
  type: string
  properties?: EventProperties
}

interface Todo {
  content: string
  status: string
  priority: string
  id: string
}

function formatAttemptModelSummary(
  attempt: Pick<BackgroundTaskAttempt, "providerId" | "modelId"> | undefined,
): string | undefined {
  if (!attempt?.providerId || !attempt.modelId) {
    return undefined
  }

  return `${attempt.providerId}/${attempt.modelId}`
}

function getPreviousAttempt(task: BackgroundTask, attemptID: string | undefined): BackgroundTaskAttempt | undefined {
  if (!attemptID || !task.attempts || task.attempts.length === 0) {
    return undefined
  }

  const attemptIndex = task.attempts.findIndex((attempt) => attempt.attemptId === attemptID)
  if (attemptIndex <= 0) {
    return undefined
  }

  return task.attempts[attemptIndex - 1]
}

function cloneAttempts(task: BackgroundTask): BackgroundTaskAttempt[] | undefined {
  if (!task.attempts) {
    return undefined
  }

  return task.attempts.map((attempt) => ({ ...attempt }))
}

function buildLocalSessionUrl(directory: string, sessionID: string): string {
  const encodedDirectory = Buffer.from(directory).toString("base64url")
  return `http://127.0.0.1:4096/${encodedDirectory}/session/${sessionID}`
}

export interface SubagentSessionCreatedEvent {
  sessionID: string
  parentID: string
  title: string
}

export type OnSubagentSessionCreated = (event: SubagentSessionCreatedEvent) => Promise<void>

export interface SubagentSessionDeletedEvent {
  sessionID: string
}

export type OnSubagentSessionDeleted = (event: SubagentSessionDeletedEvent) => Promise<void>

const MAX_TASK_REMOVAL_RESCHEDULES = 6
const MAX_COMPLETED_TASK_ARCHIVE_SIZE = 100
const PARENT_WAKE_FAILURE_REQUEUE_WINDOW_MS = 5_000

export interface BackgroundManagerConfig {
  pluginContext: PluginInput
  config?: BackgroundTaskConfig
  tmuxConfig?: TmuxConfig
  onSubagentSessionCreated?: OnSubagentSessionCreated
  onSubagentSessionDeleted?: OnSubagentSessionDeleted
  onShutdown?: () => void | Promise<void>
  enableParentSessionNotifications?: boolean
  modelFallbackControllerAccessor?: ModelFallbackControllerAccessor
  log?: typeof log
  /** Whether a session has a monitor or a background command of its own running; this manager knows only its tasks. */
  readonly hasRunningCommand?: (sessionID: string) => boolean
  /** Whether a session has a goal that will prompt it again. */
  readonly hasActiveGoal?: (sessionID: string) => boolean
  readonly reserveOwnerWork?: () => Disposable
  /** What `listBackgroundItems` answers for this parent may have changed. */
  readonly onBackgroundItemsChanged?: (parentSessionID: string) => void
}

/** The child of a cancelled task, until its abort is confirmed or given up. */
type StoppingChild = {
  readonly task: BackgroundTask
  readonly sessionId: string
  /** When the task was cancelled: a prompt stored later starts a run of somebody else's. */
  readonly cancelledAt: number
  /** The concurrency slot the child still takes. */
  readonly concurrencyKey: string | undefined
  tries: number
  /** The abort, or the check before the next one, that is under way. */
  running?: Promise<void>
}

/** The first abort included. */
const MAX_CANCEL_ABORTS = 5
/** As long as an abort may take: a history that never comes must not hold the slot. */
const CANCEL_READ_TIMEOUT_MS = 10_000

/** Its result starts no turn whatever happens, so its siblings do not wait for it to. */
const isQueuedByPerson = ({ resultWake }: BackgroundTask) => resultWake === "queue"

export class BackgroundManager {
  private tasks: Map<string, BackgroundTask>
  /** Tasks whose launching call still waits for them. */
  private readonly waitedFor = new Set<string>()
  /** The runs a person stopped by name. */
  private readonly stoppedByName = new Set<string>()
  private tasksByParentSession: Map<string, Set<string>>
  private notifications: Map<string, BackgroundTask[]>
  private pendingNotifications: Map<string, string[]>
  private pendingByParent: Map<string, Set<string>> // Track pending tasks per parent for batching
  private client: OpencodeClient
  private directory: string
  private pollingInterval?: ReturnType<typeof setInterval>
  private runAdoptionTimer?: ReturnType<typeof setTimeout>
  private pollingInFlight = false
  private concurrencyManager: ConcurrencyManager
  private shutdownTriggered = false
  private shutdownPromise?: Promise<void>
  private config?: BackgroundTaskConfig
  private tmuxEnabled: boolean
  private onSubagentSessionCreated?: OnSubagentSessionCreated
  private onSubagentSessionDeleted?: OnSubagentSessionDeleted
  private onShutdown?: () => void | Promise<void>
  private sessionRuntimeRetirementHandler?: (sessionID: string) => Promise<void>

  private queuesByKey: Map<string, QueueItem[]> = new Map()
  private processingKeys: Set<string> = new Set()
  private completionTimers: Map<string, ReturnType<typeof setTimeout>> = new Map()
  private readonly syncAttachedSessions = new Map<string, number>()
  private readonly resumesAwaitingAdmission = new Set<string>()
  private completedTaskArchive: Map<string, BackgroundTask> = new Map()
  private readonly taskGroups = new TaskGroupCollector()
  private readonly taskResults = new TaskResultTracker()
  private readonly notifiedRuns = new WeakMap<BackgroundTask, Set<string>>()
  private idleDeferralTimers: Map<string, ReturnType<typeof setTimeout>> = new Map()
  private notificationQueueByParent: Map<string, Promise<void>> = new Map()
  private readonly parentWakeNotifier: ParentWakeNotifier
  private readonly parentHistoryChanges = new ParentHistoryChanges()
  private readonly noticeSightings = new NoticeSightings()
  private parentWakeTextDeltaBuffers: Map<string, string> = new Map()
  private observedOutputSessions: Set<string> = new Set()
  /** The run start (taskOutputSince) a resumed or forked child was last seen to have output since. */
  private readonly outputSeenSince = new Map<string, number>()
  /**
   * Children that may not be finished, as their messages or events last showed: the last turn ended on an error other
   * than an abort, or a user message came after it (a prompt still waiting, or a notice only a read can tell apart).
   */
  private unsettledTurnSessions: Set<string> = new Set()
  /** The newest step of each child that events showed making a tool call: message.updated itself carries no parts. */
  private readonly toolCallSteps = new Map<string, string>()
  /** The newest user message of each child that events showed; a reply to an older one may leave it unanswered. */
  private readonly newestPrompts = new Map<string, string>()
  /**
   * Sessions whose newest assistant message is a compaction summary that runs or has failed, with the error it failed on.
   * Its errors and retries are not the turn's: what the child wrote before it stays its result, and the engine goes on
   * with an unfinished turn.
   */
  private readonly openSummaries = new Map<string, { readonly error?: unknown }>()
  /** The whole history of a child whose newest messages decided nothing, by the ids of those newest messages. */
  private readonly wholeHistories = new WeakMap<BackgroundTask, { newest: string; history: Promise<ChildHistory | "unreadable"> }>()
  /**
   * Tasks whose child stored that a person ended its turn, or whose last turn could not be read under a pause. The poll
   * reads a child whose pause is announced only for these.
   */
  private readonly pausedTurnUnread = new WeakSet<BackgroundTask>()
  private readonly silentChildren: ReturnType<typeof createSilentChildWatch>
  private readonly hasActiveGoal: (sessionID: string) => boolean
  /** Whether a session has a subagent, a result on its way, a command or a monitor of its own, which will prompt it again. */
  private readonly hasOwnWork: (sessionID: string) => boolean
  private observedIncompleteTodosBySession: Map<string, boolean> = new Map()
  private rootDescendantCounts: Map<string, number>
  private preStartDescendantReservations: Set<string>
  private enableParentSessionNotifications: boolean
  private modelFallbackControllerAccessor?: ModelFallbackControllerAccessor
  private logger: typeof log
  private loggedSessionStatusUnavailable = false
  readonly taskHistory = new TaskHistory()
  private cachedCircuitBreakerSettings?: CircuitBreakerSettings
  private readonly parentWakeSettledListeners = new Map<string, () => void>()
  private readonly scheduledFlushSettledCounts = new Map<string, number>()
  private readonly scheduledFlushSettledWaiters = new Map<string, Array<() => void>>()
  private readonly taskRecovery: TaskRecovery
  private readonly taskRunRecovery: TaskRunRecovery
  private readonly resumingSessions = new Set<string>()
  private readonly abortingSessions = new Map<string, number>()
  /** Children of cancelled tasks that have not stopped yet, by session. */
  private readonly stoppingChildren = new Map<string, StoppingChild>()
  private readonly launchingTasks = new Set<BackgroundTask>()
  private readonly resumeHandoffs = new Map<string, Promise<void>>()
  /** Prompts whose answer would be a run of its own once the current run has ended, by message ID. */
  private readonly directPrompts = new WeakMap<BackgroundTask, Map<string, DirectPrompt>>()
  /** The answer to one of `directPrompts` now being confirmed as the child's next run. */
  private readonly directChildTurns = new WeakMap<BackgroundTask, DirectChildTurn>()
  private readonly reserveOwnerWork?: () => Disposable
  private readonly onBackgroundItemsChanged?: (parentSessionID: string) => void

  setSessionRuntimeRetirementHandler(handler: (sessionID: string) => Promise<void>): void {
    this.sessionRuntimeRetirementHandler = handler
  }

  async retireSessionRuntime(sessionID: string): Promise<void> {
    if (this.shutdownTriggered) return
    if (this.resumingSessions.has(sessionID) || this.syncAttachedSessions.has(sessionID) || this.resumeHandoffs.has(sessionID)) return
    const task = this.findBySession(sessionID)
    if (task?.status === "running" || task?.status === "pending") return
    this.taskRecovery.releaseRuntimeOwnership(sessionID)
    releaseDelegatedSessionRuntime(sessionID)
    this.modelFallbackControllerAccessor?.clearSessionFallbackChain(sessionID)
    await this.sessionRuntimeRetirementHandler?.(sessionID)
  }

  async prepareSyncContinuation(sessionID: string) {
    const tracked = this.findBySession(sessionID)
    if (tracked?.status === "running" || tracked?.status === "pending") {
      throw new TaskRecoveryError(sessionID, "child is still active")
    }
    return this.taskRecovery.configurationForSync(sessionID)
  }

  constructor(config: BackgroundManagerConfig) {
    const { pluginContext, ...options } = config
    this.tasks = new Map()
    this.tasksByParentSession = new Map()
    this.notifications = new Map()
    this.pendingNotifications = new Map()
    this.pendingByParent = new Map()
    this.client = pluginContext.client
    this.taskRecovery = new TaskRecovery(this.client, {
      canDispatch: () => !this.shutdownTriggered,
      config: options.config,
      reserveOwnerWork: options.reserveOwnerWork,
    })
    this.directory = pluginContext.directory
    this.concurrencyManager = new ConcurrencyManager(options.config)
    this.config = options.config
    this.hasActiveGoal = options.hasActiveGoal ?? (() => false)
    this.hasOwnWork = (sessionID) =>
      this.hasActiveChildTasks(sessionID) ||
      this.hasPendingParentWake(sessionID) ||
      options.hasRunningCommand?.(sessionID) === true
    this.silentChildren = createSilentChildWatch({
      client: this.client,
      directory: this.directory,
      config: this.config,
      tasks: () => this.tasks.values(),
      hasOwnWork: this.hasOwnWork,
      readStatuses: (signal) => this.readSessionStatuses(signal),
      prepareNotice: (task, signal) => this.prepareChildStateNotice(task, task.wake !== "none", signal),
    })
    this.tmuxEnabled = options?.tmuxConfig?.enabled ?? false
    this.onSubagentSessionCreated = options?.onSubagentSessionCreated
    this.onSubagentSessionDeleted = options?.onSubagentSessionDeleted
    this.onShutdown = options?.onShutdown
    this.rootDescendantCounts = new Map()
    this.preStartDescendantReservations = new Set()
    this.enableParentSessionNotifications = options?.enableParentSessionNotifications ?? true
    this.modelFallbackControllerAccessor = options?.modelFallbackControllerAccessor
    this.logger = options?.log ?? log
    this.reserveOwnerWork = options.reserveOwnerWork
    this.onBackgroundItemsChanged = options.onBackgroundItemsChanged
    this.parentWakeNotifier = new ParentWakeNotifier(
      {
        client: this.client,
        directory: this.directory,
        enqueueNotificationForParent: this.enqueueNotificationForParent.bind(this),
        onPendingWakeRequeued: (sessionID) => this.updateBackgroundTaskMarker(sessionID),
        onScheduledFlushSettled: (sessionID) => this.recordScheduledFlushSettled(sessionID),
        onWakeGone: (sessionID) => this.noteParentWakeGone(sessionID),
        reserveOwnerWork: this.reserveOwnerWork,
        historyChanges: this.parentHistoryChanges,
        onLetGo: (sessionID, notices) => this.taskRunRecovery.letGo(sessionID, notices.flatMap(terminalRunIDs)),
        sightings: this.noticeSightings,
        isOutdatedNotice: (notice) => this.silentChildren.isOutdated(notice),
      },
      {
        pendingRetryMs: PENDING_PARENT_WAKE_RETRY_MS,
        acceptedMessageSkewMs: PARENT_WAKE_ACCEPTED_MESSAGE_SKEW_MS,
        toolCallDeferMaxMs: PARENT_WAKE_TOOL_CALL_DEFER_MAX_MS,
        failureRequeueWindowMs: PARENT_WAKE_FAILURE_REQUEUE_WINDOW_MS,
        userMessageInProgressWindowMs: PARENT_WAKE_USER_MESSAGE_IN_PROGRESS_WINDOW_MS,
        parentSessionActivityInProgressWindowMs: PARENT_WAKE_SESSION_ACTIVITY_IN_PROGRESS_WINDOW_MS,
        ...(this.config?.busyParentWakeDelayMs !== undefined
          ? { busyParentWakeDelayMs: this.config.busyParentWakeDelayMs }
          : {}),
      },
    )
    this.taskRunRecovery = new TaskRunRecovery({
      client: this.client,
      directory: this.directory,
      ownerIdentity: () => this.taskRecovery.ownerIdentity(),
      queue: (sessionID, notice, shouldReply, recoverDisplaced, sentAgain) => this.prepareSessionNotice(sessionID, notice, shouldReply, recoverDisplaced, sentAgain),
      hasPendingWake: (sessionID) => this.hasPendingParentWake(sessionID),
      owesRun: (sessionID, runID) => this.parentWakeNotifier.listUndeliveredWakes().some((wake) =>
        wake.sessionID === sessionID && wake.notifications.some((notice) => terminalRunIDs(notice).includes(runID.toLowerCase()))),
      settleReceipts: (sessionID, notice) => this.parentWakeNotifier.settleRunNotice(sessionID, notice),
      reserveOwnerWork: this.reserveOwnerWork,
      adopt: (record) => this.adoptRecordedRun(record),
      historyChanges: this.parentHistoryChanges,
      sightings: this.noticeSightings,
    })
    if (this.enableParentSessionNotifications) {
      this.runAdoptionTimer = setTimeout(() => {
        this.runAdoptionTimer = undefined
        const opened = openedSession()
        if (!opened) return
        void this.taskRunRecovery.startup(opened).catch((error: unknown) => {
          if (!(error instanceof Error)) throw error
          log("[background-agent] Could not adopt recorded background runs at start:", { error: error.message })
        })
      }, RUN_ADOPTION_START_DELAY_MS)
      this.runAdoptionTimer.unref?.()
    }
    this.registerProcessCleanup()
  }

  private async abortSessionWithLogging(sessionID: string, reason: string): Promise<boolean> {
    if (this.resumeHandoffs.has(sessionID) || !this.taskRecovery.owns(sessionID)) return false
    try {
      const aborted = await abortWithTimeout({ session: { abort: async (request) => {
        this.abortingSessions.set(sessionID, (this.abortingSessions.get(sessionID) ?? 0) + 1)
        try {
          return await this.client.session.abort(request)
        } finally {
          const remaining = (this.abortingSessions.get(sessionID) ?? 1) - 1
          if (remaining === 0) this.abortingSessions.delete(sessionID)
          else this.abortingSessions.set(sessionID, remaining)
        }
      } } }, sessionID)
      if (!aborted) {
        log(`[background-agent] Session abort did not complete during ${reason}:`, {
          sessionID,
        })
      }
      return aborted
    } catch (error) {
      log(`[background-agent] Failed to abort session during ${reason}:`, {
        sessionID,
        error,
      })
      return false
    }
  }

  async assertCanSpawn(parentSessionID: string): Promise<SubagentSpawnContext> {
    const spawnContext = await resolveSubagentSpawnContext(this.client, parentSessionID, this.directory)
    const maxDepth = getMaxSubagentDepth(this.config)
    if (spawnContext.childDepth > maxDepth) {
      throw createSubagentDepthLimitError({
        childDepth: spawnContext.childDepth,
        maxDepth,
        parentSessionID,
        rootSessionID: spawnContext.rootSessionID,
      })
    }

    return spawnContext
  }

  async reserveSubagentSpawn(parentSessionID: string): Promise<{
    spawnContext: SubagentSpawnContext
    descendantCount: number
    commit: () => number
    rollback: () => void
  }> {
    const spawnContext = await this.assertCanSpawn(parentSessionID)
    const maxDescendants = getMaxLiveDescendantsPerRoot(this.config)
    const currentCount = this.rootDescendantCounts.get(spawnContext.rootSessionID) ?? 0
    if (maxDescendants !== 0 && currentCount >= maxDescendants) {
      throw createSubagentDescendantLimitError({
        descendantCount: currentCount,
        maxDescendants,
        parentSessionID,
        rootSessionID: spawnContext.rootSessionID,
      })
    }
    const descendantCount = this.registerRootDescendant(spawnContext.rootSessionID)
    let settled = false

    return {
      spawnContext,
      descendantCount,
      commit: () => {
        settled = true
        return descendantCount
      },
      rollback: () => {
        if (settled) return
        settled = true
        this.unregisterRootDescendant(spawnContext.rootSessionID)
      },
    }
  }

  async acquireSyncSubagentConcurrency(model: string, taskId?: string, signal?: AbortSignal): Promise<void> {
    await this.concurrencyManager.acquire(model, taskId, signal)
  }

  /** Who holds the slots a model waits for: the background tasks, and how many slots are held by anything else. */
  listSlotHolders(model: string): { readonly tasks: readonly BackgroundTask[]; readonly others: number } {
    const key = this.concurrencyManager.getConcurrencyKey(model)
    const tasks = [...this.tasks.values()].filter((task) => task.concurrencyKey === key)
    return { tasks, others: Math.max(0, this.concurrencyManager.getCount(key) - tasks.length) }
  }

  releaseSyncSubagentConcurrency(model: string): void {
    this.concurrencyManager.release(model)
  }

  private registerRootDescendant(rootSessionID: string): number {
    const nextCount = (this.rootDescendantCounts.get(rootSessionID) ?? 0) + 1
    this.rootDescendantCounts.set(rootSessionID, nextCount)
    return nextCount
  }

  private unregisterRootDescendant(rootSessionID: string): void {
    const currentCount = this.rootDescendantCounts.get(rootSessionID) ?? 0
    if (currentCount <= 1) {
      this.rootDescendantCounts.delete(rootSessionID)
      return
    }

    this.rootDescendantCounts.set(rootSessionID, currentCount - 1)
  }

  private markPreStartDescendantReservation(task: BackgroundTask): void {
    this.preStartDescendantReservations.add(task.id)
  }

  private settlePreStartDescendantReservation(task: BackgroundTask): void {
    this.preStartDescendantReservations.delete(task.id)
  }

  private rollbackPreStartDescendantReservation(task: BackgroundTask): void {
    if (!this.preStartDescendantReservations.delete(task.id)) {
      return
    }

    if (!task.rootSessionId) {
      return
    }

    this.unregisterRootDescendant(task.rootSessionId)
  }

  private addTask(task: BackgroundTask): void {
    this.completedTaskArchive.delete(task.id)
    this.tasks.set(task.id, task)
    rememberBackgroundTask(task)
    if (!task.parentSessionId) {
      return
    }

    const taskIDs = this.tasksByParentSession.get(task.parentSessionId) ?? new Set<string>()
    taskIDs.add(task.id)
    this.tasksByParentSession.set(task.parentSessionId, taskIDs)
  }

  private removeTask(task: BackgroundTask): void {
    this.archiveCompletedTask(task)
    archiveBackgroundTask(task)
    this.tasks.delete(task.id)
    this.removeTaskFromParentIndex(task.id, task.parentSessionId)
  }

  private archiveCompletedTask(task: BackgroundTask): void {
    if (!task.sessionId) {
      return
    }
    if (task.status === "running" || task.status === "pending") {
      return
    }

    const archivedTask: BackgroundTask = {
      id: task.id,
      runId: task.runId,
      parentSessionId: task.parentSessionId,
      parentMessageId: task.parentMessageId,
      description: task.description,
      prompt: "[redacted]",
      agent: task.agent,
      sessionId: task.sessionId,
      status: task.status,
      queuedAt: task.queuedAt,
      startedAt: task.startedAt,
      completedAt: task.completedAt,
      attempts: cloneAttempts(task),
      currentAttemptID: task.currentAttemptID,
      wake: task.wake,
      ownMessagesSince: task.ownMessagesSince,
      runOutputSince: task.runOutputSince,
      cwd: task.cwd,
      model: task.model,
      error: task.error,
      category: task.category,
    }

    this.completedTaskArchive.set(task.id, archivedTask)
    if (this.completedTaskArchive.size <= MAX_COMPLETED_TASK_ARCHIVE_SIZE) {
      return
    }

    const oldestTaskID = this.completedTaskArchive.keys().next().value
    if (typeof oldestTaskID === "string") {
      this.completedTaskArchive.delete(oldestTaskID)
    }
  }

  private updateTaskParent(task: BackgroundTask, parentSessionID: string): void {
    if (task.parentSessionId === parentSessionID) {
      return
    }

    this.removeTaskFromParentIndex(task.id, task.parentSessionId)
    task.parentSessionId = parentSessionID
    const taskIDs = this.tasksByParentSession.get(parentSessionID) ?? new Set<string>()
    taskIDs.add(task.id)
    this.tasksByParentSession.set(parentSessionID, taskIDs)
  }

  private captureResumeTaskSnapshot(task: BackgroundTask, resumeParentSessionID: string): ResumeTaskSnapshot {
    return {
      run: {
        runId: task.runId,
        runOutputSince: task.runOutputSince,
        earlierMessages: task.earlierMessages,
        wake: task.wake,
        groupId: task.groupId,
        result: task.result,
        attempts: task.attempts,
        currentAttemptID: task.currentAttemptID,
        attemptCount: task.attemptCount,
        retryNotification: task.retryNotification,
      },
      prompt: task.prompt,
      originalPrompt: task.originalPrompt,
      queuedAt: task.queuedAt,
      historyEntry: this.taskHistory.getByParentSession(resumeParentSessionID).find((entry) => entry.id === task.id),
      status: task.status,
      completedAt: task.completedAt,
      error: task.error,
      startedAt: task.startedAt,
      progress: task.progress,
      parentSessionId: task.parentSessionId,
      parentMessageId: task.parentMessageId,
      parentModel: task.parentModel,
      parentAgent: task.parentAgent,
      parentTools: task.parentTools,
      concurrencyKey: task.concurrencyKey,
      concurrencyGroup: task.concurrencyGroup,
      model: task.model,
      fallbackChain: task.fallbackChain,
    }
  }

  private restoreTaskAfterSkippedResume(
    task: BackgroundTask,
    snapshot: ResumeTaskSnapshot,
    skippedStatus: Exclude<PromptAsyncGateResult["status"], "dispatched" | "queued" | "failed">,
  ): void {
    if (this.shutdownTriggered) return
    log("[background-agent] Restoring task after skipped resume prompt:", {
      taskId: task.id,
      sessionID: task.sessionId,
      skippedStatus,
    })

    const resumeParentSessionID = task.parentSessionId
    this.taskRunRecovery.discard(task)
    this.cleanupPendingByParent(task)
    this.taskHistory.restoreEntry(resumeParentSessionID, task.id, snapshot.historyEntry)

    if (task.concurrencyKey) {
      this.concurrencyManager.release(task.concurrencyKey)
    }

    task.status = snapshot.status
    Object.assign(task, snapshot.run)
    task.prompt = snapshot.prompt
    task.originalPrompt = snapshot.originalPrompt
    task.queuedAt = snapshot.queuedAt
    task.completedAt = snapshot.completedAt
    task.error = snapshot.error
    task.startedAt = snapshot.startedAt
    task.progress = snapshot.progress
    task.parentMessageId = snapshot.parentMessageId
    task.parentModel = snapshot.parentModel
    task.parentAgent = snapshot.parentAgent
    task.parentTools = snapshot.parentTools
    task.concurrencyKey = snapshot.concurrencyKey
    task.concurrencyGroup = snapshot.concurrencyGroup
    task.model = snapshot.model
    task.fallbackChain = snapshot.fallbackChain
    this.updateTaskParent(task, snapshot.parentSessionId)

    removeTaskToastTracking(task.id)
    if (task.status !== "running" && task.status !== "pending") {
      this.scheduleTaskRemoval(task.id)
    }
    this.updateBackgroundTaskMarker(task.parentSessionId)
    if (resumeParentSessionID !== task.parentSessionId) {
      this.updateBackgroundTaskMarker(resumeParentSessionID)
    }
  }

  private removeTaskFromParentIndex(taskID: string, parentSessionID: string | undefined): void {
    if (!parentSessionID) {
      return
    }

    const taskIDs = this.tasksByParentSession.get(parentSessionID)
    if (!taskIDs) {
      return
    }

    taskIDs.delete(taskID)
    if (taskIDs.size === 0) {
      this.tasksByParentSession.delete(parentSessionID)
    }
  }

  async launch(input: LaunchInput): Promise<BackgroundTask> {
    using ownerWork = this.reserveOwnerWork?.()
    log("[background-agent] launch() called with:", {
      agent: input.agent,
      model: input.model,
      description: input.description,
      parentSessionID: input.parentSessionId,
    })

    if (!input.agent || input.agent.trim() === "") {
      throw new Error("Agent parameter is required")
    }

    input = {
      ...input,
      agent: input.agent
        .trim()
        .replace(/^[\\/"']+|[\\/"']+$/g, "")
        .trim(),
    }

    if (!input.agent) {
      throw new Error("Agent parameter is required after sanitization")
    }

    const spawnReservation = await this.reserveSubagentSpawn(input.parentSessionId)

    try {
      if (this.shutdownTriggered) throw new TaskRecoveryError(input.parentSessionId, "owner shutting down")
      log("[background-agent] spawn guard passed", {
        parentSessionID: input.parentSessionId,
        rootSessionID: spawnReservation.spawnContext.rootSessionID,
        childDepth: spawnReservation.spawnContext.childDepth,
        descendantCount: spawnReservation.descendantCount,
      })

      // Create task immediately with status="pending"
      const task: BackgroundTask = {
        id: `bg_${crypto.randomUUID().slice(0, 8)}`,
        runId: crypto.randomUUID(),
        status: "pending",
        queuedAt: new Date(),
        rootSessionId: spawnReservation.spawnContext.rootSessionID,
        // Do NOT set startedAt - will be set when running
        // Do NOT set sessionID - will be set when running
        description: input.description,
        prompt: input.prompt,
        agent: input.agent,
        spawnDepth: spawnReservation.spawnContext.childDepth,
        parentSessionId: input.parentSessionId,
        parentMessageId: input.parentMessageId,
        teamRunId: input.teamRunId,
        parentModel: input.parentModel,
        parentAgent: input.parentAgent,
        parentTools: input.parentTools,
        model: input.model,
        fallbackChain: input.fallbackChain,
        skillContent: input.skillContent,
        sessionPermission: input.sessionPermission,
        attemptCount: 0,
        category: input.category,
        cwd: input.cwd,
        onSessionCreated: input.onSessionCreated,
        wake: input.wake,
        groupId: input.groupId,
        analysis: input.analysis,
      }
      const firstAttempt = startAttempt(task, input.model)
      await this.beginDurableRun(task)
      if (this.shutdownTriggered) throw new TaskRecoveryError(input.parentSessionId, "owner shutting down")

      if (input.waitedFor) {
        this.waitedFor.add(task.id)
        void input.waitedFor.then(() => {
          this.waitedFor.delete(task.id)
          this.onBackgroundItemsChanged?.(task.parentSessionId)
        })
      }
      this.addTask(task)
      this.taskHistory.record(input.parentSessionId, {
        id: task.id,
        agent: input.agent,
        description: input.description,
        status: "pending",
        category: input.category,
      })

      // Track for batched notifications immediately (pending state)
      if (input.parentSessionId) {
        const pending = this.pendingByParent.get(input.parentSessionId) ?? new Set()
        pending.add(task.id)
        this.pendingByParent.set(input.parentSessionId, pending)
      }

      // Add to queue
      const rawConcurrencyKey = this.getRawConcurrencyKeyFromInput(input)
      const key = this.concurrencyManager.getConcurrencyKey(rawConcurrencyKey)
      const queue = this.queuesByKey.get(key) ?? []
      queue.push({ task, input, attemptID: firstAttempt.attemptId, rawConcurrencyKey })
      this.queuesByKey.set(key, queue)

      log("[background-agent] Task queued:", { taskId: task.id, key, queueLength: queue.length })

      const toastManager = getTaskToastManager()
      if (toastManager) {
        toastManager.addTask({
          id: task.id,
          description: input.description,
          agent: input.agent,
          isBackground: true,
          status: "queued",
          skills: input.skills,
        })
      }

      spawnReservation.commit()
      this.markPreStartDescendantReservation(task)

      // Signal CLI run mode that background tasks are active
      this.updateBackgroundTaskMarker(input.parentSessionId)

      // Trigger processing (fire-and-forget)
      void this.processKey(key)

      return { ...task }
    } catch (error) {
      spawnReservation.rollback()
      throw error
    }
  }

  private async processKey(key: string): Promise<void> {
    if (this.processingKeys.has(key)) {
      return
    }

    this.processingKeys.add(key)

    try {
      while (!this.shutdownTriggered) {
        // Looked up for every item: a cancel that empties the queue takes it out of the map, and the next launch makes another.
        const item = this.queuesByKey.get(key)?.shift()
        if (!item) break

        try {
          await this.concurrencyManager.acquire(item.rawConcurrencyKey ?? key, item.task.id)
        } catch (error) {
          if (this.shutdownTriggered) return
          if (item.task.status === "cancelled" || item.task.status === "error" || item.task.status === "interrupt") {
            this.rollbackPreStartDescendantReservation(item.task)
            continue
          }
          throw error
        }

        const isPending = () => !this.shutdownTriggered && item.task.status === "pending"
        let requeued = false
        // Asked again after each placement, whose read of the engine's models the parent can outrun.
        while (!requeued && isPending() && movedParent(item.input)) {
          const input = await placeWaitingChild(this.client, item.input)
          requeued = isPending() && this.requeueUnderNewModel(item, input, key)
        }
        if (requeued) {
          this.concurrencyManager.release(key)
          continue
        }

        if (this.shutdownTriggered) {
          this.concurrencyManager.release(key)
          return
        }
        if (item.task.status === "cancelled" || item.task.status === "error" || item.task.status === "interrupt") {
          this.rollbackPreStartDescendantReservation(item.task)
          this.concurrencyManager.release(key)
          continue
        }

        this.launchingTasks.add(item.task)
        try {
          await this.startTask(item)
        } catch (error) {
          log("[background-agent] Error starting task:", error)
          this.rollbackPreStartDescendantReservation(item.task)

          // Mark task as error so the parent polling loop detects the failure
          // instead of leaving it in a zombie "running" state with no prompt sent
          if (item.task.currentAttemptID) {
            finalizeAttempt(
              item.task,
              item.task.currentAttemptID,
              "error",
              error instanceof Error ? error.message : String(error),
            )
          } else {
            item.task.status = "error"
            item.task.error = error instanceof Error ? error.message : String(error)
            item.task.completedAt = new Date()
          }

          if (item.task.concurrencyKey) {
            this.concurrencyManager.release(item.task.concurrencyKey)
            item.task.concurrencyKey = undefined
          } else {
            this.concurrencyManager.release(key)
          }

          removeTaskToastTracking(item.task.id)

          using preparation = this.trackNotificationPreparation(item.task.parentSessionId)
          const notice = this.captureTaskNotice(item.task)
          // Abort the orphaned session if one was created before the error
          if (item.task.sessionId) {
            clearDelegatedChildSessionBootstrap(item.task.sessionId)
            await this.abortSessionWithLogging(item.task.sessionId, "startTask error cleanup")
          }

          // Update continuation marker for CLI run mode
          this.updateBackgroundTaskMarker(item.task.parentSessionId)

          this.markForNotification(notice.task)
          this.enqueueTaskNotice(item.task, notice).catch((err) => {
            log("[background-agent] Failed to notify on startTask error:", err)
          })
        } finally {
          this.launchingTasks.delete(item.task)
        }
      }
    } finally {
      this.processingKeys.delete(key)
    }
  }

  /** Gives a waiting child its new placement. True when that needs a slot of another model, for which it then waits. */
  private requeueUnderNewModel(item: QueueItem, input: LaunchInput, key: string): boolean {
    const { task } = item
    item.input = input
    item.rawConcurrencyKey = this.getRawConcurrencyKeyFromInput(input)
    if (input.model !== task.model) changePendingModel(task, input.model)
    task.parentModel = input.parentModel
    task.fallbackChain = input.fallbackChain
    const newKey = this.concurrencyManager.getConcurrencyKey(item.rawConcurrencyKey)
    log("[background-agent] Waiting task placed again, its parent runs on another provider now:", {
      taskId: task.id, parent: input.parentModel?.providerID, model: item.rawConcurrencyKey, moved: newKey !== key,
    })
    if (newKey === key) return false
    const queue = this.queuesByKey.get(newKey) ?? []
    queue.push(item)
    this.queuesByKey.set(newKey, queue)
    void this.processKey(newKey)
    return true
  }

  private async startTask(item: QueueItem): Promise<void> {
    const { task, input } = item
    const attemptID = item.attemptID ?? ensureCurrentAttempt(task, input.model).attemptId
    const runId = task.runId

    log("[background-agent] Starting task:", {
      taskId: task.id,
      agent: input.agent,
      model: input.model,
    })

    const concurrencyKey = this.getConcurrencyKeyFromInput(input)

    const parentSession = await this.client.session
      .get({
        path: { id: input.parentSessionId },
        query: { directory: this.directory },
      })
      .catch((err) => {
        log(`[background-agent] Failed to get parent session: ${err}`)
        return null
      })
    if (this.shutdownTriggered) {
      this.concurrencyManager.release(concurrencyKey)
      return
    }
    const parentDirectory = parentSession?.data?.directory ?? this.directory
    const childDirectory = input.cwd ?? parentDirectory
    log(`[background-agent] Parent dir: ${parentSession?.data?.directory}, using: ${childDirectory}`)

    const forkChildSession = async () => ({
      data: {
        id: await forkParentAsChildSession(this.client, {
          parentSessionID: input.parentSessionId,
          title: `${input.description} (@${input.agent} fork)`,
          directory: childDirectory,
          ...(input.sessionPermission ? { permission: input.sessionPermission } : {}),
        }),
      },
      error: undefined,
    })
    const createResult = input.forkFromParent
      ? await forkChildSession()
      : await this.client.session.create({
          body: {
            parentID: input.parentSessionId,
            title: `${input.category ? `[${input.category}] ` : ""}${input.description} (@${input.agent} subagent)`,
            ...(input.sessionPermission ? { permission: input.sessionPermission } : {}),
            ...(input.model
              ? {
                  model: {
                    id: input.model.modelID,
                    providerID: input.model.providerID,
                    ...(input.model.variant ? { variant: input.model.variant } : {}),
                  },
                }
              : {}),
          } as Record<string, unknown>,
          query: {
            directory: childDirectory,
          },
        })

    if (createResult.error) {
      throw new Error(`Failed to create background session: ${createResult.error}`)
    }

    if (!createResult.data?.id) {
      throw new Error("Failed to create background session: API returned no session ID")
    }

    const sessionID = createResult.data.id
    if (input.forkFromParent) task.ownMessagesSince = Date.now()

    if (this.shutdownTriggered || TERMINAL_BACKGROUND_TASK_STATUSES.has(task.status)) {
      clearDelegatedChildSessionBootstrap(sessionID)
      await this.abortSessionWithLogging(sessionID, "cancelled pre-start cleanup")
      this.concurrencyManager.release(concurrencyKey)
      return
    }

    await input.onSessionCreated?.(sessionID)
    this.settlePreStartDescendantReservation(task)
    subagentSessions.add(sessionID)
    setSessionAgent(sessionID, input.agent)

    if (this.shutdownTriggered || TERMINAL_BACKGROUND_TASK_STATUSES.has(this.tasks.get(task.id)?.status ?? "pending")) {
      clearDelegatedChildSessionBootstrap(sessionID)
      clearSessionAgent(sessionID)
      await this.abortSessionWithLogging(sessionID, "cancelled during launch setup")
      subagentSessions.delete(sessionID)
      if (task.rootSessionId) {
        this.unregisterRootDescendant(task.rootSessionId)
      }
      this.concurrencyManager.release(concurrencyKey)
      return
    }

    const boundAttempt = bindAttemptSession(task, attemptID, sessionID, input.model)
    if (!boundAttempt) {
      clearDelegatedChildSessionBootstrap(sessionID)
      clearSessionAgent(sessionID)
      await this.abortSessionWithLogging(sessionID, "stale attempt binding cleanup")
      subagentSessions.delete(sessionID)
      if (task.rootSessionId) {
        this.unregisterRootDescendant(task.rootSessionId)
      }
      this.concurrencyManager.release(concurrencyKey)
      return
    }

    task.progress = {
      toolCalls: 0,
      lastUpdate: new Date(),
    }
    task.concurrencyKey = concurrencyKey
    task.concurrencyGroup = concurrencyKey

    if (task.retryNotification) {
      const attemptNumber = boundAttempt.attemptNumber
      const previousAttempt = getPreviousAttempt(task, boundAttempt.attemptId)
      const failedSessionID = previousAttempt?.sessionId ?? task.retryNotification.previousSessionID
      const failedModel = formatAttemptModelSummary(previousAttempt) ?? task.retryNotification.failedModel
      const failedError = previousAttempt?.error ?? task.retryNotification.failedError
      const retryModel = formatAttemptModelSummary(boundAttempt) ?? task.retryNotification.nextModel
      using preparation = this.trackNotificationPreparation(task.parentSessionId)
      const parentPromptContext = await this.resolveParentWakePromptContext(task)
      this.queuePendingParentWake(
        task.parentSessionId,
        childNotice({ id: task.id, description: task.description, sessionId: sessionID }, `running again on a fallback model, attempt ${attemptNumber}`, [
          ["model", retryModel], ["link", buildLocalSessionUrl(childDirectory, sessionID), 1000],
          ["failed_session", failedSessionID], ["failed_model", failedModel], ["error", failedError, 1000],
        ], ""),
        parentPromptContext,
        false,
        PENDING_PARENT_WAKE_DEBOUNCE_MS,
      )
      task.retryNotification = undefined
    }

    this.taskHistory.record(input.parentSessionId, {
      id: task.id,
      sessionID,
      agent: input.agent,
      description: input.description,
      status: "running",
      category: input.category,
      startedAt: task.startedAt,
    })
    this.startPolling()

    // Fire-and-forget prompt via promptAsync (no response body needed)
    // OpenCode prompt payload accepts model provider/model IDs and top-level variant only.
    // Temperature/topP and provider-specific options are applied through chat.params.
    const launchModel = input.model
      ? {
          providerID: input.model.providerID,
          modelID: input.model.modelID,
        }
      : undefined
    const launchVariant = input.model?.variant

    if (input.model) {
      applySessionPromptParams(sessionID, input.model)
    }

    const userDenied: Record<string, boolean> = {}
    if (input.userPermission) {
      for (const [tool, value] of Object.entries(input.userPermission)) {
        if (value === "deny") userDenied[tool] = false
      }
    }

    const launchTools = {
      task: false,
      call_omo_agent: true,
      question: false,
      ...userDenied,
      ...getAgentToolRestrictions(input.agent, {
        includeTeamToolDenylist: input.teamRunId === undefined,
      }),
      ...(input.analysis && { read: false, call_omo_agent: false, look_at: false }),
    }
    setSessionTools(sessionID, launchTools)
    await this.taskRecovery.persist(task, launchTools, childDirectory)
    await this.beginDurableRun(task)
    const launchGeneration = this.taskRecovery.generation(sessionID)
    const current = () => !this.shutdownTriggered && this.tasks.get(task.id) === task && task.status === "running" &&
      task.sessionId === sessionID && task.runId === runId && task.currentAttemptID === attemptID
    const ready = () => this.afterResumeHandoff(sessionID, current)

    log("[background-agent] Launching task:", { taskId: task.id, sessionID, agent: input.agent })
    registerDelegatedChildSessionBootstrap({
      sessionID,
      promptText: input.prompt,
      fallbackChain: input.fallbackChain,
      category: input.category,
      providerPin: input.providerPin,
      parent: { sessionID: input.parentSessionId, providerID: input.parentModel?.providerID },
      system: input.skillContent,
      tools: launchTools,
      modelFallbackControllerAccessor: this.modelFallbackControllerAccessor,
    })

    const toastManager = getTaskToastManager()
    if (toastManager) {
      toastManager.updateTask(task.id, "running")
    }

    log("[background-agent] Calling prompt (fire-and-forget) for launch with:", {
      sessionID,
      agent: input.agent,
      model: input.model,
      hasSkillContent: !!input.skillContent,
      promptLength: input.prompt.length,
    })

    const promptBody = {
      agent: input.agent,
      ...(launchModel ? { model: launchModel } : {}),
      ...(launchVariant ? { variant: launchVariant } : {}),
      system: input.skillContent,
      tools: launchTools,
      parts: [createInternalAgentTextPart(input.prompt), ...(input.fileParts ?? [])],
    }
    const promptOrigin = createPromptOrigin("subagent")

    this.taskRecovery
      .dispatch(
        {
          path: { id: sessionID },
          body: promptBody,
          query: { directory: childDirectory },
        },
        launchGeneration,
        {
          promptOrigin,
          isCurrent: ready,
          // The child was just created or forked: it has no turn of its own a prompt could cut into.
          checkToolState: false,
          onDispatchStarted: () =>
            invokeTmuxSessionCreatedCallback({
              callback: this.onSubagentSessionCreated,
              tmuxEnabled: this.tmuxEnabled,
              suppress: input.suppressTmuxSpawn === true,
              sessionID,
              parentID: input.parentSessionId,
              title: input.description,
              log,
            }),
        },
      )
      .catch(async (error) => {
        while (this.resumeHandoffs.has(sessionID)) await this.resumeHandoffs.get(sessionID)
        if (!current() || !this.taskRecovery.owns(sessionID, launchGeneration)) return
        // Retry with fallback agent if the original agent was unregistered (e.g., after a model switch)
        if (isAgentNotFoundError(error) && input.agent !== FALLBACK_AGENT) {
          log("[background-agent] Agent not found, retrying with fallback agent", {
            original: input.agent,
            fallback: FALLBACK_AGENT,
            taskId: task.id,
          })
          try {
            const fallbackBody = buildFallbackBody(promptBody, FALLBACK_AGENT, {
              includeTeamToolDenylist: input.teamRunId === undefined,
            })
            const fallbackTools = fallbackBody.tools as Record<string, boolean>
            setSessionTools(sessionID, fallbackTools)
            updateSessionAgent(sessionID, FALLBACK_AGENT)
            registerDelegatedChildSessionBootstrap({
              sessionID,
              promptText: input.prompt,
              fallbackChain: input.fallbackChain,
              category: input.category,
              providerPin: input.providerPin,
              parent: { sessionID: input.parentSessionId, providerID: input.parentModel?.providerID },
              system: input.skillContent,
              tools: fallbackTools,
              modelFallbackControllerAccessor: this.modelFallbackControllerAccessor,
            })
            task.agent = FALLBACK_AGENT
            await this.taskRecovery.persist(task, fallbackTools, childDirectory)
            while (this.resumeHandoffs.has(sessionID)) await this.resumeHandoffs.get(sessionID)
            if (!current()) return
            const fallbackGeneration = this.taskRecovery.generation(sessionID)
            await this.taskRecovery.dispatch(
              {
                path: { id: sessionID },
                body: fallbackBody,
                query: { directory: childDirectory },
              },
              fallbackGeneration,
              // The first send was refused before anything was stored, so the child still has no turn of its own.
              { promptOrigin, isCurrent: ready, checkToolState: false },
            )
            return
          } catch (retryError) {
            while (this.resumeHandoffs.has(sessionID)) await this.resumeHandoffs.get(sessionID)
            if (!current() || !this.taskRecovery.owns(sessionID)) return
            log("[background-agent] Fallback agent also failed:", retryError)
          }
        }

        log("[background-agent] promptAsync error:", error)
        const resolvedTask = this.resolveTaskAttemptBySession(sessionID)
        const existingTask = resolvedTask?.task
        if (resolvedTask && !resolvedTask.isCurrent) {
          log("[background-agent] Ignoring prompt error from stale attempt session", {
            sessionID,
            currentAttemptID: resolvedTask.task.currentAttemptID,
            attemptID: resolvedTask.attemptID,
          })
          return
        }
        if (existingTask) {
          const errorInfo = {
            name: extractErrorName(error),
            message: extractErrorMessage(error),
            statusCode: extractErrorStatusCode(error),
          }
          if (await this.tryFallbackRetry(existingTask, errorInfo, "promptAsync.launch")) {
            return
          }
          while (this.resumeHandoffs.has(sessionID)) await this.resumeHandoffs.get(sessionID)
          if (!current()) return

          const errorMessage = errorInfo.message ?? (error instanceof Error ? error.message : String(error))
          const terminalError =
            errorMessage.includes("agent.name") || errorMessage.includes("undefined") || isAgentNotFoundError(error)
              ? `Agent "${input.agent}" not found. Make sure the agent is registered in your opencode.json or provided by a plugin.`
              : errorMessage
          using preparation = this.trackNotificationPreparation(existingTask.parentSessionId)
          if (existingTask.currentAttemptID) {
            finalizeAttempt(existingTask, existingTask.currentAttemptID, "interrupt", terminalError)
          } else {
            existingTask.status = "interrupt"
            existingTask.error = terminalError
            existingTask.completedAt = new Date()
          }
          if (existingTask.rootSessionId) {
            this.unregisterRootDescendant(existingTask.rootSessionId)
          }
          if (existingTask.concurrencyKey) {
            this.concurrencyManager.release(existingTask.concurrencyKey)
            existingTask.concurrencyKey = undefined
          }

          removeTaskToastTracking(existingTask.id)

          const notice = this.captureTaskNotice(existingTask)
          // Abort the session to prevent infinite polling hang
          // Awaited to prevent dangling promise during subagent teardown (Bun/WebKit SIGABRT)
          clearDelegatedChildSessionBootstrap(sessionID)
          await this.abortSessionWithLogging(sessionID, "launch error cleanup")

          this.markForNotification(notice.task)
          this.enqueueTaskNotice(existingTask, notice).catch((err) => {
            log("[background-agent] Failed to notify on error:", err)
          })
        }
      })
  }

  getTask(id: string): BackgroundTask | undefined {
    return this.tasks.get(id) ?? this.completedTaskArchive.get(id) ?? getRegisteredBackgroundTask(id)
  }

  getTasksSnapshot(): BackgroundTaskSnapshot[] {
    return toBackgroundTaskSnapshots(this.tasks.values())
  }

  getTasksByParentSession(sessionID: string): BackgroundTask[] {
    const taskIDs = this.tasksByParentSession.get(sessionID)
    if (!taskIDs) {
      const result: BackgroundTask[] = []
      for (const task of this.tasks.values()) {
        if (task.parentSessionId === sessionID) {
          result.push(task)
        }
      }
      return result
    }

    const tasks: BackgroundTask[] = []
    for (const taskID of taskIDs) {
      const task = this.tasks.get(taskID)
      if (task) {
        tasks.push(task)
      }
    }
    return tasks
  }

  /**
   * Return whether a session has direct child background tasks still in flight.
   *
   * Intentionally checks immediate children only, not all descendants. A
   * grandchild's completion wake is addressed to its immediate parent session,
   * never to this ancestor, so blocking on descendants would make the sync poll
   * loop wait for grandchildren it can never be woken for (returning a stale
   * pre-grandchild turn after the settle window, or hitting the sync timeout for
   * long-running descendants). When a deliverable genuinely depends on a
   * grandchild, the direct child stays running until that grandchild resolves, so
   * the immediate-child check already covers it; when the child fire-and-forgets
   * a grandchild, this session correctly does not wait for work it cannot consume.
   */
  hasActiveChildTasks(sessionID: string): boolean {
    return this.getTasksByParentSession(sessionID).some((t) => t.status === "running" || t.status === "pending")
  }

  /**
   * Return whether a parent-wake notification for this session is queued, scheduled,
   * mid-dispatch, or dispatched-but-not-yet-consumed. Lets a sync poll loop keep
   * waiting across the gap between "all children finished" and "the
   * notification-triggered turn started", instead of declaring the task complete
   * during that window. The in-flight check is essential: while a wake is being
   * dispatched the pending entry is already deleted and the dispatched entry is not
   * yet tracked, so the other three maps would all report false for several seconds.
   * The notification-preparation check covers the earlier window: a child is marked
   * terminal (so it no longer counts as active) before the completion path finishes
   * awaiting its session teardown and queues the wake, so without it the predicate
   * would report false between the status flip and the wake landing in the pending map.
   */
  hasPendingParentWake(sessionID: string): boolean {
    return this.hasUndeliveredParentWake(sessionID) || this.notificationQueueByParent.has(sessionID) ||
      this.parentWakeNotifier.hasDispatchedParentWake(sessionID)
  }

  /**
   * Calls `listener` once, when `hasPendingParentWake` turns false for this session. A session has one listener: a later
   * one takes its place. Returns what takes this one away.
   */
  onceParentWakeSettled(sessionID: string, listener: () => void): () => void {
    this.parentWakeSettledListeners.set(sessionID, listener)
    return () => {
      if (this.parentWakeSettledListeners.get(sessionID) === listener) this.parentWakeSettledListeners.delete(sessionID)
    }
  }

  /**
   * Something `hasPendingParentWake` counts is gone. Looked at in a moment, because a wake that is sent again leaves one
   * place before it enters the next.
   */
  private noteParentWakeGone(sessionID: string): void {
    if (!this.parentWakeSettledListeners.has(sessionID)) return
    queueMicrotask(() => {
      const listener = this.parentWakeSettledListeners.get(sessionID)
      if (!listener || this.shutdownTriggered || this.hasPendingParentWake(sessionID)) return
      this.parentWakeSettledListeners.delete(sessionID)
      listener()
    })
  }

  private hasUndeliveredParentWake(sessionID: string): boolean {
    return (
      this.parentWakeNotifier.hasNotificationPreparation(sessionID) ||
      this.parentWakeNotifier.getPendingParentWakes().has(sessionID) ||
      this.parentWakeNotifier.getPendingParentWakeTimers().has(sessionID) ||
      this.parentWakeNotifier.hasInFlightParentWakeDispatch(sessionID)
    )
  }

  /** The parent's unfinished tasks, without those a call of its turn waits for: stopping one would cut that turn off. */
  private backgroundTasksOf(parentSessionID: string): BackgroundTask[] {
    return this.getTasksByParentSession(parentSessionID).filter((task) =>
      (task.status === "running" || task.status === "pending") && !this.waitedFor.has(task.id))
  }

  /** What runs for this session as its background tasks, and the ended ones with the message that holds their result. */
  listBackgroundItems(parentSessionID: string): BackgroundItem[] {
    const running = this.backgroundTasksOf(parentSessionID)
    const ended = this.taskResults.list(parentSessionID).flatMap((result) => {
      const { notice, messageID } = result
      if (notice && messageID === undefined && !this.parentWakeNotifier.followsNotice(parentSessionID, notice.text)) {
        this.taskResults.drop(result.task.runId)
        return []
      }
      return [endedItem(result)]
    })
    return [...running.map(runningItem), ...ended]
  }

  /**
   * The person's choice for a task's result. Answers with what will happen; undefined when nothing is left to choose. With
   * `stop` they are about to stop the task, so its result is no news to them, but a choice they made before stays.
   */
  setResultWake(parentSessionID: string, taskId: string, wake: BackgroundTaskResultWake, stop = false): { wake: BackgroundTaskResultWake; late: boolean } | undefined {
    const task = this.backgroundTasksOf(parentSessionID).find((task) => task.id === taskId)
    if (stop && (!task || !this.stopsQuietly(parentSessionID, task))) return task && { wake: resultStartsTurn(task) ? "turn" : "queue", late: false }
    const result = task ? undefined : this.taskResults.list(parentSessionID).findLast((result) => result.task.id === taskId)
    if (!task && !result) return undefined
    if (result?.notice) {
      const sent = result.wake ?? "turn"
      return { wake: sent, late: sent !== wake }
    }
    // A fan-out group reports in one notice, so its members share the choice, whether they have ended or not.
    const groupId = (task ?? result?.task)?.groupId
    const shares = (other: BackgroundTask) => other === task || other === result?.task || (groupId !== undefined && other.groupId === groupId)
    for (const member of this.getTasksByParentSession(parentSessionID).filter(shares)) {
      member.resultWake = wake
      this.taskRunRecovery.setResultWake(member, wake)
    }
    for (const member of this.taskResults.list(parentSessionID).filter(({ task }) => shares(task))) {
      member.wake = wake
      member.task.resultWake = wake
      this.taskRunRecovery.setResultWake(member.task, wake)
    }
    return { wake, late: false }
  }

  /** Whether a task a person is about to stop reports without a turn. A fan-out group's one notice does once they stopped every member. */
  private stopsQuietly(parentSessionID: string, task: BackgroundTask): boolean {
    if (task.resultWake !== undefined) return false
    const run = ({ runId, id }: BackgroundTask) => runId ?? id
    this.stoppedByName.add(run(task))
    if (task.groupId === undefined) return true
    return [...this.getTasksByParentSession(parentSessionID), ...this.taskResults.list(parentSessionID).map(({ task }) => task)]
      .every((other) => other.groupId !== task.groupId || this.stoppedByName.has(run(other)))
  }

  /** Stops a task because a person asked. Undefined for one that is not this session's or has ended; false when it could not be stopped. */
  async stopBackgroundItem(parentSessionID: string, taskId: string): Promise<boolean | undefined> {
    const task = this.backgroundTasksOf(parentSessionID).find((task) => task.id === taskId)
    return task && this.cancelTask(task.id, { source: "background.stop", reason: "Stopped by the user", byPerson: true })
  }

  private updateBackgroundTaskMarker(parentSessionID: string): void {
    this.onBackgroundItemsChanged?.(parentSessionID)
    const tasks = this.getTasksByParentSession(parentSessionID)
    const activeTasks = tasks.filter((t) => t.status === "running" || t.status === "pending")
    writeBackgroundTaskMarker({
      directory: this.directory,
      parentSessionID,
      activeTaskCount: activeTasks.length,
      hasUndeliveredParentWake: this.hasUndeliveredParentWake(parentSessionID),
    })
  }

  getAllDescendantTasks(sessionID: string): BackgroundTask[] {
    const result: BackgroundTask[] = []
    const directChildren = this.getTasksByParentSession(sessionID)

    for (const child of directChildren) {
      result.push(child)
      if (child.sessionId) {
        const descendants = this.getAllDescendantTasks(child.sessionId)
        result.push(...descendants)
      }
    }

    return result
  }

  findBySession(sessionID: string): BackgroundTask | undefined {
    for (const task of this.tasks.values()) {
      if (task.sessionId === sessionID) {
        return task
      }
      if (findAttemptBySession(task, sessionID)) {
        return task
      }
    }
    return undefined
  }

  /**
   * Marks a session as being polled by a run_in_background=false continuation so the
   * completion cleanup timer neither drops the task nor deletes the session underneath it.
   * The returned detach restarts the cleanup grace window once the waiter leaves.
   */
  attachSyncContinuation(sessionID: string): () => void {
    using ownerWork = this.reserveOwnerWork?.()
    this.syncAttachedSessions.set(sessionID, (this.syncAttachedSessions.get(sessionID) ?? 0) + 1)
    let detached = false
    return () => {
      if (detached) return
      detached = true
      const count = this.syncAttachedSessions.get(sessionID)
      if (count === undefined) return
      if (count > 1) {
        this.syncAttachedSessions.set(sessionID, count - 1)
        return
      }
      this.syncAttachedSessions.delete(sessionID)
      const task = this.findBySession(sessionID)
      if (!task || !TERMINAL_BACKGROUND_TASK_STATUSES.has(task.status)) return
      if (this.completionTimers.has(task.id)) return
      this.scheduleTaskRemoval(task.id)
    }
  }

  private resolveTaskAttemptBySession(
    sessionID: string,
  ): { task: BackgroundTask; attemptID?: string; isCurrent: boolean } | undefined {
    if (this.resumeHandoffs.has(sessionID) || !this.taskRecovery.owns(sessionID)) return undefined
    const task = this.findBySession(sessionID)
    if (!task) {
      return undefined
    }

    const attempt = findAttemptBySession(task, sessionID)
    if (!attempt) {
      return {
        task,
        attemptID: undefined,
        isCurrent: task.sessionId === sessionID,
      }
    }

    return {
      task,
      attemptID: attempt.attemptId,
      isCurrent: task.currentAttemptID === attempt.attemptId,
    }
  }

  private getConcurrencyKeyFromInput(input: LaunchInput): string {
    return this.concurrencyManager.getConcurrencyKey(this.getRawConcurrencyKeyFromInput(input))
  }

  private getRawConcurrencyKeyFromInput(input: LaunchInput): string {
    return this.getRawConcurrencyKeyFromTask(input)
  }

  /** A look waits for no subtask of its model, which can hold a slot for hours; its own time limit frees its slot. */
  private getRawConcurrencyKeyFromTask(task: Pick<BackgroundTask, "model" | "agent" | "analysis">): string {
    const modelKey = task.model ? `${task.model.providerID}/${task.model.modelID}` : task.agent
    return task.analysis ? `look_at:${modelKey}` : modelKey
  }

  /**
   * Track a task created elsewhere (e.g., from task) for notification tracking.
   * This allows tasks created by other tools to receive the same toast/prompt notifications.
   */
  async trackTask(input: ExternalTaskInput): Promise<BackgroundTask> {
    using ownerWork = this.reserveOwnerWork?.()
    return await this.trackExternalTask(input)
  }

  private async trackExternalTask(input: ExternalTaskInput): Promise<BackgroundTask> {
    const existingTask = this.tasks.get(input.taskId)
    if (existingTask) {
      // P2 fix: Clean up old parent's pending set BEFORE changing parent
      // Otherwise cleanupPendingByParent would use the new parent ID
      const parentChanged = input.parentSessionId !== existingTask.parentSessionId
      if (parentChanged) {
        this.cleanupPendingByParent(existingTask) // Clean from OLD parent
        this.updateTaskParent(existingTask, input.parentSessionId)
      }
      if (input.parentAgent !== undefined) {
        existingTask.parentAgent = input.parentAgent
      }
      if (!existingTask.concurrencyGroup) {
        existingTask.concurrencyGroup = input.concurrencyKey
          ? this.concurrencyManager.getConcurrencyKey(input.concurrencyKey)
          : existingTask.agent
      }

      if (existingTask.sessionId) {
        subagentSessions.add(existingTask.sessionId)
      }
      this.startPolling()

      // Track for batched notifications if task is pending or running
      if (existingTask.status === "pending" || existingTask.status === "running") {
        const pending = this.pendingByParent.get(input.parentSessionId) ?? new Set()
        pending.add(existingTask.id)
        this.pendingByParent.set(input.parentSessionId, pending)
      } else if (!parentChanged) {
        // Only clean up if parent didn't change (already cleaned above if it did)
        this.cleanupPendingByParent(existingTask)
      }

      log("[background-agent] External task already registered:", {
        taskId: existingTask.id,
        sessionID: existingTask.sessionId,
        status: existingTask.status,
      })

      return existingTask
    }

    const slotModel = input.heldSlot ?? input.concurrencyKey
    const concurrencyKey = slotModel ? this.concurrencyManager.getConcurrencyKey(slotModel) : undefined
    const concurrencyGroup = concurrencyKey ?? input.agent ?? "task"

    // Acquire concurrency slot if a key is provided
    if (concurrencyKey && input.heldSlot === undefined) {
      await this.concurrencyManager.acquire(concurrencyKey)
    }

    const task: BackgroundTask = {
      id: input.taskId,
      runId: crypto.randomUUID(),
      sessionId: input.sessionId,
      parentSessionId: input.parentSessionId,
      parentMessageId: "",
      description: input.description,
      prompt: "",
      agent: input.agent || "task",
      status: "running",
      startedAt: input.startedAt ?? new Date(),
      runOutputSince: input.startedAt?.getTime(),
      progress: {
        toolCalls: 0,
        lastUpdate: new Date(),
      },
      parentAgent: input.parentAgent,
      wake: input.wake,
      concurrencyKey,
      concurrencyGroup,
    }
    ensureCurrentAttempt(task)

    try {
      if (input.adopted) task.cwd = await this.recordAdoptedChild(task, input.sessionId)
      await this.beginDurableRun(task)
      if (this.shutdownTriggered) throw new TaskRecoveryError(input.sessionId, "owner shutting down")
    } catch (error) {
      if (concurrencyKey && input.heldSlot === undefined) this.concurrencyManager.release(concurrencyKey)
      throw error
    }
    this.addTask(task)
    subagentSessions.add(input.sessionId)
    this.startPolling()
    this.taskHistory.record(input.parentSessionId, {
      id: task.id,
      sessionID: input.sessionId,
      agent: input.agent || "task",
      description: input.description,
      status: "running",
      startedAt: task.startedAt,
    })

    if (input.parentSessionId) {
      const pending = this.pendingByParent.get(input.parentSessionId) ?? new Set()
      pending.add(task.id)
      this.pendingByParent.set(input.parentSessionId, pending)
    }

    log("[background-agent] Registered external task:", { taskId: task.id, sessionID: input.sessionId })

    return task
  }

  /**
   * Takes over a still-running foreground child without touching it: the child keeps running, and its completion
   * notice wakes the parent like any background task's. A session that already has a finished task record (a
   * foreground continuation of a background child) revives that record rather than adding a second one, because
   * session events are matched to the first task holding the session. `startedAt` is when the foreground call
   * started, so the task's reported duration covers its whole run. A slot the call holds for the child (`heldSlot`, its
   * model) goes along: once this resolves, the caller must not release it.
   */
  async adoptForegroundSession(input: {
    sessionId: string
    parentSessionId: string
    description: string
    agent: string
    parentAgent?: string
    wake: BackgroundTaskWake
    startedAt: Date
    heldSlot?: string
  }): Promise<BackgroundTask> {
    using ownerWork = this.reserveOwnerWork?.()
    if (!this.taskRecovery.owns(input.sessionId)) throw new TaskRecoveryError(input.sessionId, "ownership changed")
    const existing = this.findBySession(input.sessionId)
    if (!existing) {
      return await this.trackExternalTask({ ...input, taskId: `bg_${crypto.randomUUID().slice(0, 8)}`, adopted: true })
    }
    const alreadyRuns = () => {
      if (TERMINAL_BACKGROUND_TASK_STATUSES.has(existing.status)) return false
      existing.wake = input.wake
      this.takeHeldSlot(existing, input.heldSlot)
      return true
    }
    if (alreadyRuns()) return existing
    // The finished task must not be removed while the server is asked about its child.
    const completionTimer = this.completionTimers.get(existing.id)
    if (completionTimer) {
      clearTimeout(completionTimer)
      this.completionTimers.delete(existing.id)
    }
    // Before any change, because it can fail, and then the finished task stays as it is.
    const cwd = await this.recordAdoptedChild(existing, input.sessionId).catch((error: unknown) => {
      if (completionTimer && TERMINAL_BACKGROUND_TASK_STATUSES.has(existing.status)) this.scheduleTaskRemoval(existing.id)
      throw error
    })
    if (alreadyRuns()) return existing
    existing.wake = input.wake

    if (existing.parentSessionId !== input.parentSessionId) {
      this.cleanupPendingByParent(existing)
      this.updateTaskParent(existing, input.parentSessionId)
    }
    const runId = crypto.randomUUID()
    existing.cwd = cwd
    await this.beginDurableRun({ ...existing, runId, startedAt: input.startedAt, resultWake: undefined })
    if (this.shutdownTriggered) throw new TaskRecoveryError(input.sessionId, "owner shutting down")
    this.beginTaskRun(existing, { runId, status: "running", startedAt: input.startedAt })
    this.takeHeldSlot(existing, input.heldSlot)
    existing.progress = { toolCalls: 0, lastUpdate: new Date() }
    if (input.parentAgent !== undefined) existing.parentAgent = input.parentAgent
    subagentSessions.add(input.sessionId)
    const pending = this.pendingByParent.get(input.parentSessionId) ?? new Set()
    pending.add(existing.id)
    this.pendingByParent.set(input.parentSessionId, pending)
    this.startPolling()
    log("[background-agent] Revived a finished task record for an adopted foreground child:", {
      taskId: existing.id,
      sessionID: input.sessionId,
    })
    return existing
  }

  /**
   * Writes the ownership record that recovery needs to go on with a child after a restart; `launch` writes it for its own.
   * Returns the child's directory when it is not this manager's. A server that does not answer in time ends it with an
   * error, and then nothing is written later either.
   */
  private async recordAdoptedChild(task: BackgroundTask, sessionId: string): Promise<string | undefined> {
    const limit = new AbortController()
    const late = Promise.withResolvers<never>()
    limit.signal.addEventListener("abort", () => late.reject(limit.signal.reason), { once: true })
    const timer = setTimeout(
      () => limit.abort(new TaskRecoveryError(sessionId, `the server did not answer in ${ADOPTION_DEADLINE_MS} ms`)),
      ADOPTION_DEADLINE_MS,
    )
    try {
      return await Promise.race([this.writeAdoptedChildRecord(task, sessionId, limit.signal), late.promise])
    } finally {
      clearTimeout(timer)
    }
  }

  private async writeAdoptedChildRecord(
    task: BackgroundTask,
    sessionId: string,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    // A child used again after its runtime was retired has a record without an owner here; `recover` proves whose it is.
    if (this.taskRecovery.hasRecord(sessionId) && !this.taskRecovery.generation(sessionId)) await this.taskRecovery.recover(sessionId, signal)
    const { data: child } = await this.client.session.get({ path: { id: sessionId }, signal }).catch((error: unknown) => {
      log("[background-agent] Could not read an adopted child's session; recording it as this directory's:", { sessionId, error: String(error) })
      return { data: undefined }
    })
    const directory = child?.directory ?? task.cwd ?? this.directory
    const tools = getSessionTools(sessionId) ?? { ...getAgentToolRestrictions(task.agent), task: false, question: false }
    // The record names the session the child was created in, which is not the caller for a child continued from elsewhere.
    await this.taskRecovery.persist({ ...task, sessionId, parentSessionId: child?.parentID ?? task.parentSessionId }, tools, directory, signal)
    return directory === this.directory ? undefined : directory
  }

  /** Gives a task the slot a foreground call held for it, or frees that slot if the task has one of its own. */
  private takeHeldSlot(task: BackgroundTask, model: string | undefined): void {
    if (model === undefined) return
    if (task.concurrencyKey) {
      this.concurrencyManager.release(model)
      return
    }
    task.concurrencyKey = this.concurrencyManager.getConcurrencyKey(model)
    task.concurrencyGroup = task.concurrencyKey
  }

  /**
   * Tracks a run a dead owner left whose child still works or waits in a pause, as that run: the poll then announces
   * its pause, resumption and result as for any task. The child is never prompted. False when it cannot be taken over.
   */
  private async adoptRecordedRun(record: TaskRunRecord): Promise<boolean> {
    const sessionId = record.childSessionId
    if (!sessionId || this.shutdownTriggered || this.findBySession(sessionId) || this.tasks.has(record.taskId)) return false
    using ownerWork = this.reserveOwnerWork?.()
    const recovered = await this.taskRecovery.recover(sessionId)
    if (this.shutdownTriggered || !this.taskRecovery.owns(sessionId)) return false
    const startedAt = new Date(record.startedAt)
    const task: BackgroundTask = {
      ...recovered,
      id: record.taskId,
      runId: record.runId,
      parentSessionId: record.parentSessionId,
      description: record.description,
      status: "running",
      startedAt,
      runOutputSince: record.startedAt,
      progress: { toolCalls: 0, lastUpdate: new Date() },
      wake: record.wake,
      resultWake: record.resultWake,
    }
    ensureCurrentAttempt(task)
    this.addTask(task)
    subagentSessions.add(sessionId)
    setParent(sessionId, { sessionID: record.parentSessionId })
    setSessionAgent(sessionId, task.agent)
    const pending = this.pendingByParent.get(task.parentSessionId) ?? new Set()
    pending.add(task.id)
    this.pendingByParent.set(task.parentSessionId, pending)
    this.taskHistory.record(task.parentSessionId, {
      id: task.id, sessionID: sessionId, agent: task.agent, description: task.description, status: "running", startedAt,
    })
    this.startPolling()
    log("[background-agent] Adopted a recorded background run:", { taskId: task.id, sessionID: sessionId, runId: record.runId })
    return true
  }

  /** Undoes the route of a continuation that never started, once. */
  private returnToLastRoute(task: BackgroundTask): void {
    Object.assign(task, task.lastRoute)
    task.lastRoute = undefined
  }

  private beginTaskRun(
    task: BackgroundTask,
    run: { runId: string; status: "pending" | "running"; startedAt?: Date },
  ): void {
    // Also a run that is no continuation goes on from where the child last ran, and may take it elsewhere.
    this.returnToLastRoute(task)
    // The run it was cancelled in is over: a direct prompt or a foreground call has started another.
    const stopping = task.sessionId ? this.stoppingChildren.get(task.sessionId) : undefined
    if (stopping) this.releaseStoppingChild(stopping)
    task.childAbort = undefined
    task.runId = run.runId
    task.status = run.status
    task.startedAt = run.startedAt
    task.runOutputSince = run.startedAt?.getTime() ?? Date.now()
    task.earlierMessages = undefined
    task.answeredPrompts = undefined
    task.openTodosNote = undefined
    this.wholeHistories.delete(task)
    task.completedAt = undefined
    task.error = undefined
    task.result = undefined
    task.groupId = undefined
    task.resultWake = undefined
    task.stoppedByPerson = undefined
    task.attemptCount = 0
    task.retryNotification = undefined
    task.currentAttemptID = undefined
    task.pausedAt = undefined
    task.unpausedFrom = undefined
    task.passedPause = undefined
    // A new run waits on its own errors and prompts, not on the counts the previous run ended with.
    resetTurnWaits(task)
    forgetFailedStepWait(task)
    ensureCurrentAttempt(task)
  }

  async resume(input: ResumeInput): Promise<BackgroundTask> {
    if (this.shutdownTriggered) throw new TaskRecoveryError(input.sessionId, "owner shutting down")
    if (this.resumeHandoffs.has(input.sessionId)) throw new TaskRecoveryError(input.sessionId, "another continuation is taking over this run")
    if (this.resumingSessions.has(input.sessionId)) {
      throw new Error(
        `Task for session ${input.sessionId} is already being resumed and cannot accept another continuation. ` +
          "Wait for it to complete before resuming it with task_id.",
      )
    }
    using ownerWork = this.reserveOwnerWork?.()
    this.resumingSessions.add(input.sessionId)
    try {
      // The abort of a cancel that is still open would hit the new run.
      await this.stoppingChildren.get(input.sessionId)?.running
      if (this.stoppingChildren.has(input.sessionId)) {
        throw new Error(
          `The task in session ${input.sessionId} was cancelled, but its child has not stopped yet; the abort is being repeated. ` +
            "Try again in a moment.",
        )
      }
      const tracked = this.findBySession(input.sessionId)
      const retired =
        tracked &&
        TERMINAL_BACKGROUND_TASK_STATUSES.has(tracked.status) &&
        !this.taskRecovery.generation(input.sessionId) &&
        this.taskRecovery.hasRecord(input.sessionId)
      const recovered = !tracked || Boolean(retired)
      const existingTask = tracked ?? (await this.taskRecovery.recover(input.sessionId))
      if (retired) {
        const restored = await this.taskRecovery.recover(input.sessionId)
        existingTask.agent = restored.agent
        existingTask.model = restored.model
        existingTask.sessionPermission = restored.sessionPermission
      }
      if (!this.taskRecovery.owns(input.sessionId)) throw new TaskRecoveryError(input.sessionId, "ownership changed")
      if (!tracked) {
        this.addTask(existingTask)
        subagentSessions.add(input.sessionId)
        setSessionAgent(input.sessionId, existingTask.agent)
      }
      return await this.resumeOwnedTask(existingTask, input, recovered)
    } finally {
      this.resumingSessions.delete(input.sessionId)
    }
  }

  private async resumeOwnedTask(
    existingTask: BackgroundTask,
    input: ResumeInput,
    recovered: boolean,
  ): Promise<BackgroundTask> {
    if (!existingTask.sessionId) {
      throw new Error(`Task has no sessionID: ${existingTask.id}`)
    }

    if (existingTask.status === "running") {
      if (input.offerHandoff && existingTask.sessionId === input.sessionId &&
          existingTask.parentSessionId === input.parentSessionId && !existingTask.teamRunId && existingTask.runId && existingTask.currentAttemptID) {
        const { runId, currentAttemptID } = existingTask
        input.offerHandoff(() => this.reserveRefusedRun(existingTask, input, { runId, currentAttemptID }))
      }
      throw new Error(
        `Task ${existingTask.id} is currently running and cannot accept a continuation prompt. ` +
          "Wait for it to complete before resuming it with task_id.",
      )
    }

    if (existingTask.status === "pending" && existingTask.pendingResume) {
      throw new Error(
        `Task ${existingTask.id} already has a continuation queued for admission and cannot accept another one. ` +
          "Wait for it to start and complete before resuming it with task_id.",
      )
    }

    if (this.resumesAwaitingAdmission.has(existingTask.id)) {
      throw new Error(
        `Task ${existingTask.id} is already being resumed and cannot accept another continuation. ` +
          "Wait for it to complete before resuming it with task_id.",
      )
    }

    // Persist only after the refusals above: every persist mints a new generation, which would orphan a continuation already queued for admission.
    const resumeTools = this.taskRecovery.tools(existingTask.sessionId) ?? {
      task: false,
      call_omo_agent: true,
      question: false,
      ...getAgentToolRestrictions(existingTask.agent, {
        includeTeamToolDenylist: existingTask.teamRunId === undefined,
      }),
    }
    const { sessionId } = existingTask
    const runId = crypto.randomUUID()
    this.returnToLastRoute(existingTask)
    const placed = await input.place?.(existingTask, input.parentModel)
    // The slot follows the model: a child moved to another provider waits with that provider's children.
    const route = placed && {
      ...placed,
      ...(placed.model ? { concurrencyGroup: this.getRawConcurrencyKeyFromTask({ ...existingTask, ...placed }) } : {}),
    }
    await this.taskRecovery.persist({ ...existingTask, ...route, runId }, resumeTools, existingTask.cwd ?? this.directory)
    const resumeGeneration = this.taskRecovery.generation(existingTask.sessionId)
    const before = await this.readChildMessages(existingTask.sessionId, CHILD_HISTORY_WINDOW)
    await this.beginDurableRun({
      ...existingTask,
      ...route,
      runId,
      parentSessionId: input.parentSessionId,
      wake: input.wake ?? existingTask.wake,
      resultWake: undefined,
      startedAt: undefined,
      queuedAt: new Date(),
    })
    if (this.shutdownTriggered) throw new TaskRecoveryError(input.sessionId, "owner shutting down")

    const resumeSnapshot = this.captureResumeTaskSnapshot(existingTask, input.parentSessionId)
    Object.assign(existingTask, route)
    this.beginTaskRun(existingTask, { runId, status: "pending" })
    if (before !== "unreadable") existingTask.earlierMessages = earlierMessages(before, before.length < CHILD_HISTORY_WINDOW)
    const completionTimer = this.completionTimers.get(existingTask.id)
    if (completionTimer) {
      clearTimeout(completionTimer)
      this.completionTimers.delete(existingTask.id)
    }

    // Re-acquire concurrency using the persisted concurrency group
    const concurrencyKey = this.concurrencyManager.getConcurrencyKey(
      existingTask.concurrencyGroup ?? existingTask.agent,
    )
    if (this.concurrencyManager.tryAcquire(concurrencyKey)) {
      // Reserve the task before yielding: a concurrent resume in the same turn must be refused, not queued behind this one.
      this.resumesAwaitingAdmission.add(existingTask.id)
      try {
        // Yield one turn so a same-turn second resume observes the reservation before this task flips to running.
        await Promise.resolve()
        return await this.startResumedTask(existingTask, input, resumeSnapshot, concurrencyKey, {
          resumeTools,
          resumeGeneration,
          recovered,
        })
      } finally {
        this.resumesAwaitingAdmission.delete(existingTask.id)
      }
    }
    const admission = this.concurrencyManager.acquire(concurrencyKey, existingTask.id)
    const resumeToken = {}
    existingTask.pendingResume = resumeToken
    const { model, fallbackChain, concurrencyGroup } = resumeSnapshot
    const lastRoute = { model, fallbackChain, concurrencyGroup }
    existingTask.lastRoute = lastRoute
    existingTask.queuedAt = new Date()
    this.updateTaskParent(existingTask, input.parentSessionId)
    existingTask.parentMessageId = input.parentMessageId
    existingTask.parentModel = input.parentModel
    existingTask.parentAgent = input.parentAgent
    if (input.parentTools) existingTask.parentTools = input.parentTools
    existingTask.wake = input.wake ?? existingTask.wake
    if (input.parentSessionId) {
      const pending = this.pendingByParent.get(input.parentSessionId) ?? new Set<string>()
      pending.add(existingTask.id)
      this.pendingByParent.set(input.parentSessionId, pending)
    }
    this.taskHistory.record(input.parentSessionId, {
      id: existingTask.id,
      sessionID: existingTask.sessionId,
      agent: existingTask.agent,
      description: existingTask.description,
      status: "pending",
      category: existingTask.category,
    })
    getTaskToastManager()?.addTask({
      id: existingTask.id,
      description: existingTask.description,
      agent: existingTask.agent,
      isBackground: true,
      status: "queued",
    })
    this.updateBackgroundTaskMarker(existingTask.parentSessionId)
    const waits = () => !this.shutdownTriggered && existingTask.status === "pending" && existingTask.pendingResume === resumeToken
    const start = async (input: ResumeInput, key: string, generation: string | undefined): Promise<void> => {
      if (!waits()) return this.concurrencyManager.release(key)
      const parentModel = input.place && movedParent(input)
      if (!parentModel) {
        await this.startResumedTask(existingTask, input, resumeSnapshot, key, { resumeTools, resumeGeneration: generation, recovered })
        return
      }
      let newGeneration = generation
      try {
        // From where the child last ran, not from where this continuation was to go: that is what "it stays" means.
        const placed = await input.place?.({ ...existingTask, ...lastRoute }, parentModel)
        if (waits() && placed) {
          existingTask.fallbackChain = placed.fallbackChain
          changePendingModel(existingTask, placed.model ?? lastRoute.model)
          existingTask.concurrencyGroup = placed.model ? this.getRawConcurrencyKeyFromTask(existingTask) : lastRoute.concurrencyGroup
          // Its record names the old route. Writing it again makes a new generation, which the start has to know.
          await this.taskRecovery.persist(existingTask, resumeTools, existingTask.cwd ?? this.directory)
          newGeneration = this.taskRecovery.generation(sessionId)
        }
      } catch (error) {
        this.concurrencyManager.release(key)
        throw error
      }
      const newKey = this.concurrencyManager.getConcurrencyKey(existingTask.concurrencyGroup ?? existingTask.agent)
      if (waits() && newKey !== key) {
        this.concurrencyManager.release(key)
        await this.concurrencyManager.acquire(newKey, existingTask.id)
        return start({ ...input, parentModel }, newKey, newGeneration)
      }
      return start({ ...input, parentModel }, key, newGeneration)
    }
    admission
      .then(() => start(input, concurrencyKey, resumeGeneration))
      .catch(async (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        this.logger("[background-agent] Queued resume was not admitted:", { taskId: existingTask.id, error: message })
        if (!waits()) return
        // Its parent was told that the child goes on, so it has to hear that it doesn't.
        existingTask.pendingResume = undefined
        await this.interruptTaskFromAsyncPromptFailure(
          existingTask, `The queued continuation was not started, and its prompt was not sent: ${message}`, "queued continuation", { abort: false },
        )
      })
    return existingTask
  }

  private afterResumeHandoff(sessionId: string, current: () => boolean): boolean | Promise<boolean> {
    const pending = this.resumeHandoffs.get(sessionId)
    return pending ? pending.then(() => this.afterResumeHandoff(sessionId, current)) : current()
  }

  private reserveRefusedRun(task: BackgroundTask, input: ResumeInput, identity: Pick<BackgroundTask, "runId" | "currentAttemptID">) {
    const { sessionId, parentSessionId } = input
    if (this.shutdownTriggered || this.tasks.get(task.id) !== task || task.status !== "running" ||
        task.sessionId !== sessionId || task.parentSessionId !== parentSessionId || task.runId !== identity.runId ||
        task.currentAttemptID !== identity.currentAttemptID || this.resumingSessions.has(sessionId) || this.abortingSessions.has(sessionId) ||
        this.syncAttachedSessions.has(sessionId) || this.launchingTasks.has(task) || this.resumeHandoffs.has(sessionId) ||
        !this.taskRecovery.owns(sessionId)) return undefined

    const reservation = Promise.withResolvers<void>()
    this.resumeHandoffs.set(sessionId, reservation.promise)
    const finish = (relinquish: boolean) => {
      if (this.resumeHandoffs.get(sessionId) !== reservation.promise) return
      try {
        if (relinquish) this.relinquishRefusedRun(task, parentSessionId)
      } finally {
        this.resumeHandoffs.delete(sessionId)
        reservation.resolve()
      }
    }
    return { commit: () => finish(true), release: (stopped = false) => finish(stopped) }
  }

  private relinquishRefusedRun(task: BackgroundTask, parentSessionId: string): void {
    task.status = "cancelled"
    task.completedAt = new Date()
    if (task.concurrencyKey) {
      this.concurrencyManager.release(task.concurrencyKey)
      task.concurrencyKey = undefined
    }
    if (task.rootSessionId) this.unregisterRootDescendant(task.rootSessionId)
    for (const timers of [this.completionTimers, this.idleDeferralTimers]) {
      clearTimeout(timers.get(task.id))
      timers.delete(task.id)
    }
    this.cleanupPendingByParent(task)
    this.clearNotificationsForTask(task.id)
    this.removeTask(task)
    this.clearTaskHistoryWhenParentTasksGone(parentSessionId)
    removeTaskToastTracking(task.id)
    this.updateBackgroundTaskMarker(parentSessionId)
    this.taskRunRecovery.discard(task)
  }

  private async startResumedTask(
    existingTask: BackgroundTask,
    input: ResumeInput,
    resumeSnapshot: ResumeTaskSnapshot,
    concurrencyKey: string,
    {
      resumeTools,
      resumeGeneration,
      recovered,
    }: { resumeTools: Record<string, boolean>; resumeGeneration: string | undefined; recovered: boolean },
  ): Promise<BackgroundTask> {
    if (this.shutdownTriggered) {
      this.concurrencyManager.release(concurrencyKey)
      return existingTask
    }
    const sessionID = existingTask.sessionId
    if (!sessionID) throw new Error(`Task has no sessionID: ${existingTask.id}`)
    this.openSummaries.delete(sessionID)
    existingTask.pendingResume = undefined
    existingTask.lastRoute = undefined
    existingTask.originalPrompt ??= existingTask.prompt
    existingTask.prompt = input.prompt
    existingTask.concurrencyKey = concurrencyKey
    existingTask.concurrencyGroup = concurrencyKey

    this.updateTaskParent(existingTask, input.parentSessionId)
    existingTask.parentMessageId = input.parentMessageId
    existingTask.parentModel = input.parentModel
    existingTask.parentAgent = input.parentAgent
    if (input.parentTools) {
      existingTask.parentTools = input.parentTools
    }
    // Bind the new attempt, so finalization projects this run's start rather than the earlier run's.
    const attempt = ensureCurrentAttempt(existingTask)
    bindAttemptSession(existingTask, attempt.attemptId, sessionID, existingTask.model)
    // The earlier run's answer stays in the session; until this run writes its own, the child is not done.
    existingTask.runOutputSince = existingTask.startedAt?.getTime()
    existingTask.wake = input.wake ?? existingTask.wake
    this.taskHistory.record(input.parentSessionId, {
      id: existingTask.id,
      sessionID: existingTask.sessionId,
      agent: existingTask.agent,
      description: existingTask.description,
      status: "running",
      category: existingTask.category,
      startedAt: existingTask.startedAt,
    })

    existingTask.progress = {
      toolCalls: existingTask.progress?.toolCalls ?? 0,
      toolCallWindow: existingTask.progress?.toolCallWindow,
      countedToolPartIDs: existingTask.progress?.countedToolPartIDs,
      lastUpdate: new Date(),
    }

    this.startPolling()
    if (existingTask.sessionId) {
      subagentSessions.add(existingTask.sessionId)
    }

    if (input.parentSessionId) {
      const pending = this.pendingByParent.get(input.parentSessionId) ?? new Set()
      pending.add(existingTask.id)
      this.pendingByParent.set(input.parentSessionId, pending)
    }

    const toastManager = getTaskToastManager()
    if (toastManager) {
      toastManager.addTask({
        id: existingTask.id,
        description: existingTask.description,
        agent: existingTask.agent,
        isBackground: true,
      })
    }

    log("[background-agent] Resuming task:", { taskId: existingTask.id, sessionID: existingTask.sessionId })

    log("[background-agent] Resuming task - calling prompt (fire-and-forget) with:", {
      sessionID: existingTask.sessionId,
      agent: existingTask.agent,
      model: existingTask.model,
      promptLength: input.prompt.length,
    })

    // Fire-and-forget prompt via promptAsync (no response body needed)
    // Resume uses the same PromptInput contract as launch: model IDs plus top-level variant.
    const resumeModel = existingTask.model
      ? {
          providerID: existingTask.model.providerID,
          modelID: existingTask.model.modelID,
        }
      : undefined
    const resumeVariant = existingTask.model?.variant
    const runId = existingTask.runId
    const isCurrent = () => !this.shutdownTriggered && this.tasks.get(existingTask.id) === existingTask &&
      existingTask.runId === runId && existingTask.currentAttemptID === attempt.attemptId && existingTask.status === "running" &&
      existingTask.sessionId === sessionID && this.taskRecovery.owns(sessionID, resumeGeneration)
    const ready = () => this.afterResumeHandoff(sessionID, isCurrent)

    if (existingTask.model) {
      applySessionPromptParams(sessionID, existingTask.model)
    }

    this.dispatchResumedPrompt({
      mode: "async",
      client: this.client,
      sessionID,
      source: "background-agent-resume",
      settleMs: 0,
      ...promptOriginDispatchOptions(createPromptOrigin("subagent"), { oneTurnRoute: true }),
      checkToolState: !recovered,
      shouldDispatch: ready,
      input: {
        path: { id: sessionID },
        body: {
          agent: existingTask.agent,
          ...(resumeModel ? { model: resumeModel } : {}),
          ...(resumeVariant ? { variant: resumeVariant } : {}),
          tools: (() => {
            const tools: Record<string, boolean> = {
              ...resumeTools,
              task: false,
              call_omo_agent: true,
              question: false,
              ...getAgentToolRestrictions(existingTask.agent, {
                includeTeamToolDenylist: existingTask.teamRunId === undefined,
              }),
            }
            for (const [name, allowed] of Object.entries(resumeTools)) {
              if (!allowed) tools[name] = false
            }
            setSessionTools(sessionID, tools)
            return tools
          })(),
          parts: [createInternalAgentTextPart(input.prompt)],
        },
        query: { directory: existingTask.cwd ?? this.directory },
      },
    })
      .then(async (promptResult) => {
        while (this.resumeHandoffs.has(sessionID)) await this.resumeHandoffs.get(sessionID)
        if (!isCurrent()) return
        if (promptResult.status === "failed") {
          if (isAmbiguousPostDispatchPromptFailure(promptResult)) {
            log(
              "[background-agent] resume prompt may have been accepted before ambiguous failure; continuing to poll",
              {
                taskId: existingTask.id,
                sessionID: existingTask.sessionId,
                error: promptResult.error instanceof Error ? promptResult.error.message : String(promptResult.error),
              },
            )
            return
          }
          throw promptResult.error
        }
        if (promptResult.status === "queued") {
          log("[background-agent] resume prompt queued by prompt dispatcher:", {
            taskId: existingTask.id,
            sessionID: existingTask.sessionId,
            queuedBy: promptResult.queuedBy,
          })
          return
        }
        if (promptResult.status !== "dispatched") {
          log("[background-agent] resume prompt skipped by promptAsync gate:", {
            taskId: existingTask.id,
            sessionID: existingTask.sessionId,
            status: promptResult.status,
          })
          if (existingTask.status === "running") this.restoreTaskAfterSkippedResume(existingTask, resumeSnapshot, promptResult.status)
        }
      })
      .catch(async (error) => {
        while (this.resumeHandoffs.has(sessionID)) await this.resumeHandoffs.get(sessionID)
        if (!isCurrent()) return
        log("[background-agent] resume prompt error:", error)
        const errorInfo = {
          name: extractErrorName(error),
          message: extractErrorMessage(error),
          statusCode: extractErrorStatusCode(error),
        }
        if (await this.tryFallbackRetry(existingTask, errorInfo, "promptAsync.resume")) {
          return
        }

        while (this.resumeHandoffs.has(sessionID)) await this.resumeHandoffs.get(sessionID)
        if (!isCurrent()) return
        const errorMessage = errorInfo.message ?? (error instanceof Error ? error.message : String(error))
        using preparation = this.trackNotificationPreparation(existingTask.parentSessionId)
        finalizeAttempt(existingTask, attempt.attemptId, "interrupt", errorMessage)
        this.taskHistory.record(existingTask.parentSessionId, {
          id: existingTask.id,
          sessionID: existingTask.sessionId,
          agent: existingTask.agent,
          description: existingTask.description,
          status: "interrupt",
          category: existingTask.category,
          startedAt: existingTask.startedAt,
          completedAt: existingTask.completedAt,
        })
        if (existingTask.rootSessionId) {
          this.unregisterRootDescendant(existingTask.rootSessionId)
        }

        // Release concurrency on error to prevent slot leaks
        if (existingTask.concurrencyKey) {
          this.concurrencyManager.release(existingTask.concurrencyKey)
          existingTask.concurrencyKey = undefined
        }

        removeTaskToastTracking(existingTask.id)

        const notice = this.captureTaskNotice(existingTask)
        // Abort the session to prevent infinite polling hang
        // Awaited to prevent dangling promise during subagent teardown (Bun/WebKit SIGABRT)
        if (existingTask.sessionId) {
          clearDelegatedChildSessionBootstrap(existingTask.sessionId)
          await this.abortSessionWithLogging(existingTask.sessionId, "resume error cleanup")
        }

        this.markForNotification(notice.task)
        this.enqueueTaskNotice(existingTask, notice).catch((err) => {
          log("[background-agent] Failed to notify on resume error:", err)
        })
      })

    return existingTask
  }

  private async dispatchResumedPrompt<TInput>(args: InternalPromptDispatchArgs<TInput>): Promise<PromptAsyncGateResult> {
    using ownerWork = this.reserveOwnerWork?.()
    return await dispatchInternalPrompt({ ...args, queueBehavior: "defer", reserveDispatch: this.reserveOwnerWork })
  }

  private async checkSessionTodos(sessionID: string): Promise<boolean> {
    const openTodos = await this.readOpenTodos(sessionID)
    // Unreadable ones count as open: the poll reads them again.
    return openTodos === "unreadable" || openTodos.length > 0
  }

  /** What a session's todos that are neither completed nor cancelled say. */
  private async readOpenTodos(sessionID: string): Promise<readonly string[] | "unreadable"> {
    const observedIncompleteTodos = this.observedIncompleteTodosBySession.get(sessionID)
    if (observedIncompleteTodos === false || typeof this.client.session.todo !== "function") {
      return []
    }

    try {
      const response = await this.client.session.todo({
        path: { id: sessionID },
      })
      if (isRecord(response) && response.error) throw response.error
      const todos = normalizeSDKResponse(response, [] as Todo[], { preferResponseOnMissingData: true })
      if (!todos || todos.length === 0) {
        this.observedIncompleteTodosBySession.set(sessionID, false)
        return []
      }

      const incomplete = todos.filter((t) => t.status !== "completed" && t.status !== "cancelled")
      this.observedIncompleteTodosBySession.set(sessionID, incomplete.length > 0)
      return incomplete.map((t) => t.content)
    } catch (error) {
      log("[background-agent] Failed to check session todos:", {
        sessionID,
        error,
      })
      return "unreadable"
    }
  }

  /** Whether something this process knows of is to prompt the child again. */
  private willBePrompted(sessionID: string): boolean {
    return this.hasOwnWork(sessionID) || this.hasActiveGoal(sessionID) || hasPendingInternalPrompt(sessionID)
  }

  /** Reads anew whether the child is idle, unpaused and still at this answer. False when that cannot be told. */
  private async stillStandsAt(task: BackgroundTask, sessionID: string, answerID: string): Promise<boolean> {
    const statuses = await this.readSessionStatuses()
    if (!statuses) return false
    const status = statuses[sessionID]
    if (readChildPause(status) || (status && status.type !== "idle")) return false
    // Last, because a prompt is stored before the child turns busy.
    const history = await this.readChildHistory(sessionID)
    return history !== "unreadable" && lastAnswer(history.messages, { apart: this.directPrompts.get(task) })?.id === answerID
  }

  private markSessionOutputObserved(sessionID: string): void {
    this.observedOutputSessions.add(sessionID)
  }

  private clearDispatchedParentWake(sessionID: string): void {
    this.clearParentWakeTextDeltaBuffers(sessionID)
    this.parentWakeNotifier.clearDispatchedParentWake(sessionID)
  }

  private async requeueDispatchedParentWake(sessionID: string, reason: string): Promise<boolean> {
    return this.parentWakeNotifier.requeueDispatchedParentWake(sessionID, reason)
  }

  private clearSessionOutputObserved(sessionID: string): void {
    this.observedOutputSessions.delete(sessionID)
    this.outputSeenSince.delete(sessionID)
    this.unsettledTurnSessions.delete(sessionID)
    this.toolCallSteps.delete(sessionID)
    this.newestPrompts.delete(sessionID)
    this.openSummaries.delete(sessionID)
  }

  private clearSessionTodoObservation(sessionID: string): void {
    this.observedIncompleteTodosBySession.delete(sessionID)
  }

  private shouldHoldDispatchedParentWakeForTextDelta(
    eventType: string,
    partInfo: ReturnType<typeof resolveMessagePartInfo>,
    sessionID: string,
    wake: PendingParentWake | undefined,
  ): boolean {
    if (eventType !== "message.part.delta") {
      return false
    }
    if (!wake) {
      return false
    }
    if (!partInfo || typeof partInfo.delta !== "string") {
      return false
    }
    if (partInfo.field !== "text" && partInfo.type !== "text") {
      return false
    }

    const key = this.parentWakeTextDeltaBufferKey(sessionID, partInfo)
    const candidate = `${this.parentWakeTextDeltaBuffers.get(key) ?? ""}${partInfo.delta}`
    const shouldHold =
      wake.notifications.some((notice) => {
        const { text } = createNoticeTextPart(notice)
        return text.startsWith(candidate) || text.replace(/<\/?system-reminder>/g, "").startsWith(candidate)
      }) || hasInternalInitiatorMarker(candidate)
    if (shouldHold) {
      this.parentWakeTextDeltaBuffers.set(key, candidate)
    } else {
      this.parentWakeTextDeltaBuffers.delete(key)
    }
    return shouldHold
  }

  private parentWakeTextDeltaBufferKey(sessionID: string, partInfo: ReturnType<typeof resolveMessagePartInfo>): string {
    return `${sessionID}:${partInfo?.id ?? "unknown"}`
  }

  private clearParentWakeTextDeltaBuffers(sessionID: string): void {
    const prefix = `${sessionID}:`
    for (const key of this.parentWakeTextDeltaBuffers.keys()) {
      if (key.startsWith(prefix)) {
        this.parentWakeTextDeltaBuffers.delete(key)
      }
    }
  }

  private canObserveDirectChildTurn(task: BackgroundTask, sessionID: string): boolean {
    return (
      !this.shutdownTriggered &&
      task.sessionId === sessionID &&
      !task.teamRunId &&
      TERMINAL_BACKGROUND_TASK_STATUSES.has(task.status) &&
      !this.syncAttachedSessions.has(sessionID) &&
      !syncSubagentSessions.has(sessionID) &&
      !this.resumingSessions.has(sessionID) &&
      this.taskRecovery.owns(sessionID) &&
      this.tasks.get(task.id) === task
    )
  }

  private observeDirectChildMessage(task: BackgroundTask, sessionID: string, info: Record<string, unknown>): void {
    if (!this.canObserveDirectChildTurn(task, sessionID)) return
    if (info.role === "user") {
      const created = isRecord(info.time) ? info.time.created : undefined
      const completed = task.completedAt?.getTime()
      if (
        typeof info.id !== "string" || info.noReply === true || completed === undefined ||
        typeof created !== "number" || !Number.isFinite(created) || created < completed
      ) return
      if (!this.directPrompts.get(task)?.has(info.id)) this.rememberDirectPrompt(task, info.id, { created })
      return
    }

    // One answer at a time: the run it starts also reports an answer that arrives while it is being confirmed.
    if (info.role !== "assistant" || typeof info.parentID !== "string" || this.directChildTurns.has(task)) return
    const prompt = this.directPrompts.get(task)?.get(info.parentID)
    if (!prompt || (prompt.cutOff && !goesOnAfter(prompt.cutOff, info))) return
    // The prompt of a turn that was given up stays remembered until its next run has begun, should this attempt not get there.
    if (!prompt.cutOff) this.forgetAnsweredPrompts(task, info.parentID)
    const candidate = { messageID: info.parentID, startedAt: new Date(prompt.created), previousRunId: task.runId, prompt }
    this.directChildTurns.set(task, candidate)
    void this.confirmDirectChildTurn(task, sessionID, candidate)
      .catch((error: unknown) => {
        log("[background-agent] Could not track the direct child turn:", { sessionID, error })
      })
      .finally(() => {
        if (this.directChildTurns.get(task) === candidate) this.directChildTurns.delete(task)
      })
  }

  /**
   * The engine's rule: a reply answers its own prompt and every prompt stored before it. Forgets them all and returns the
   * replied prompt, or undefined when it was not remembered.
   */
  private forgetAnsweredPrompts(task: BackgroundTask, parentID: string): DirectPrompt | undefined {
    const prompts = this.directPrompts.get(task)
    const replied = prompts?.get(parentID)
    if (!prompts || !replied) return replied
    for (const [id, prompt] of prompts) if (prompt.created <= replied.created) prompts.delete(id)
    return replied
  }

  private rememberDirectPrompt(task: BackgroundTask, messageID: string, prompt: DirectPrompt): void {
    const prompts = this.directPrompts.get(task) ?? new Map<string, DirectPrompt>()
    prompts.set(messageID, prompt)
    this.directPrompts.set(task, prompts)
  }

  /**
   * A child the prompt wait ends still has its waiting prompts stored: should the engine start one after all, the answer
   * is tracked as the child's next run, as the answer to a prompt stored after the run ended would be. Called before the
   * run ends, because an answer can arrive while its notice is being queued.
   */
  private rememberWaitingPrompts(task: BackgroundTask, lastTurn: LastTurn | undefined): void {
    if (lastTurn?.kind !== "waiting") return
    for (const { id, created, text } of lastTurn.prompts) {
      if (id === undefined) continue
      this.rememberDirectPrompt(task, id, { created: created ?? Date.now(), waited: { ...(text !== undefined && { text }) } })
    }
  }

  /**
   * Whether a prompt remembered for this child is still stored with no answer in its history, so the engine may yet run
   * it. Reads the newest messages only when a prompt is remembered; a history that cannot be read counts as waiting. Read-only: an
   * answer seen here is still taken up by its own message event.
   */
  private async hasWaitingDirectPrompt(task: BackgroundTask, sessionID: string): Promise<boolean> {
    const prompts = this.directPrompts.get(task)
    if (!prompts || prompts.size === 0) return false
    const history = await this.readChildHistory(sessionID)
    if (history === "unreadable") return true
    const stored = new Map<string, number>()
    for (const { info } of history.messages) {
      if (info?.role === "user" && info.id) stored.set(info.id, info.time?.created ?? 0)
    }
    // A reply answers its own prompt and every prompt stored before it, as the engine counts them.
    let newestReplied = -Infinity
    for (const { info } of history.messages) {
      const repliedAt = info?.role === "assistant" && info.parentID ? stored.get(info.parentID) : undefined
      if (repliedAt !== undefined) newestReplied = Math.max(newestReplied, repliedAt)
    }
    // A prompt missing from the newest messages may be older than them, not gone.
    return [...prompts].some(([id, prompt]) =>
      prompt.created > newestReplied && (stored.has(id) || !history.complete))
  }

  private async confirmDirectChildTurn(task: BackgroundTask, sessionID: string, candidate: DirectChildTurn): Promise<void> {
    using ownerWork = this.reserveOwnerWork?.()
    const { waited } = candidate.prompt
    // A waiting prompt was read before the run ended. One OMO wrote itself, such as a retry, carries on the task's own prompt.
    const prompt = waited
      ? (waited.text ?? task.prompt)
      : await readDirectChildPrompt(this.client, {
          sessionID,
          messageID: candidate.messageID,
          directory: task.cwd ?? this.directory,
        })
    if (prompt === undefined || this.directChildTurns.get(task) !== candidate ||
        task.runId !== candidate.previousRunId || !this.canObserveDirectChildTurn(task, sessionID)) return

    const runId = crypto.randomUUID()
    // A turn given up too soon is still the work the person chose for; any other prompt begins new work.
    const resultWake = candidate.prompt.cutOff ? task.resultWake : undefined
    try {
      await this.beginDurableRun({ ...task, runId, startedAt: candidate.startedAt, resultWake })
    } catch (error) {
      if (!candidate.prompt.cutOff) throw error
      // Its parent was told that the turn did not go on, so the run is followed also without a record that outlives this process.
      log("[background-agent] Could not record the run of a turn that goes on after all:", { sessionID, error })
    }
    if (
      this.directChildTurns.get(task) !== candidate ||
      task.runId !== candidate.previousRunId ||
      !this.canObserveDirectChildTurn(task, sessionID)
    ) {
      this.taskRunRecovery.discard({ ...task, runId })
      return
    }
    const completionTimer = this.completionTimers.get(task.id)
    if (completionTimer) {
      clearTimeout(completionTimer)
      this.completionTimers.delete(task.id)
    }
    this.beginTaskRun(task, { runId, status: "running", startedAt: candidate.startedAt })
    task.resultWake = resultWake
    // The answer that started this run was seen before it began.
    task.answeredPrompts = new Set([candidate.messageID])
    // An event that rewrote the prompt's row while its answer was confirmed remembered it again; this run answers it.
    this.forgetAnsweredPrompts(task, candidate.messageID)
    task.originalPrompt ??= task.prompt
    task.prompt = prompt
    task.progress = { toolCalls: 0, lastUpdate: new Date() }
    this.clearSessionOutputObserved(sessionID)
    this.clearSessionTodoObservation(sessionID)
    if (task.rootSessionId) this.registerRootDescendant(task.rootSessionId)
    subagentSessions.add(sessionID)
    setSessionAgent(sessionID, task.agent)
    const pending = this.pendingByParent.get(task.parentSessionId) ?? new Set<string>()
    pending.add(task.id)
    this.pendingByParent.set(task.parentSessionId, pending)
    this.taskHistory.record(task.parentSessionId, {
      id: task.id,
      sessionID,
      agent: task.agent,
      description: task.description,
      status: "running",
      category: task.category,
      startedAt: task.startedAt,
    })
    this.updateBackgroundTaskMarker(task.parentSessionId)
    this.startPolling()
    if (candidate.idleObserved) this.handleEvent({ type: "session.idle", properties: { sessionID } })
  }

  handleEvent(event: Event): void {
    if (this.shutdownTriggered) return
    this.parentHistoryChanges.record(event)
    const props = event.properties

    if (event.type.startsWith(SESSION_NEXT_EVENT_PREFIX)) {
      const sessionID = resolveSessionEventID(props)
      const partInfo = resolveSessionNextPartInfo(event.type, props)
      if (!sessionID || !partInfo) return

      this.handleEvent({
        type: "message.part.updated",
        properties: { sessionID, part: partInfo },
      })
      return
    }

    if (event.type === "message.updated") {
      const info = props?.info
      if (!isRecord(info)) return

      const sessionID = resolveMessageEventSessionID(props)
      const role = info.role
      if (!sessionID) return
      notePersonStop(sessionID, info)
      if (isEmptyNoProgressAssistantTurnInfo(info)) {
        const dispatchedWake = this.parentWakeNotifier.getLegacyDispatchedParentWake(sessionID)
        if (dispatchedWake) {
          this.parentWakeNotifier.requeueDispatchedParentWakeAfterEmptyAssistantTurn(sessionID)
          return
        }
      }
      this.parentWakeNotifier.recordParentSessionActivity(sessionID)

      if (messageUpdatedInfoHasParentWakeOutput(info, role)) {
        this.clearDispatchedParentWake(sessionID)
      }

      if (role === "tool") {
        this.markSessionOutputObserved(sessionID)
      }

      if (role !== "assistant" && role !== "user") return

      const compactionSummary = role === "assistant" && info.summary === true
      if (role === "assistant") {
        const succeeded = !info.error && isRecord(info.time) && typeof info.time.completed === "number"
        if (compactionSummary && !succeeded) this.openSummaries.set(sessionID, { error: info.error })
        else this.openSummaries.delete(sessionID)
      }

      const resolved = this.resolveTaskAttemptBySession(sessionID)
      if (!resolved?.isCurrent) return

      const { task } = resolved
      this.wholeHistories.delete(task)
      // session.idle reads this when it completes on output seen in events, without fetching the messages.
      // An event carries no parts, so a user message holds the child until a read tells a notice from a prompt.
      // A step still running, or one the engine goes on from (tool-calls), holds it too: an unpaused child is idle for a
      // moment before it is busy, and its next step is stored before it has a finish.
      // A compaction summary ends with "stop" whatever the turn behind it did, so the mark ignores it, as readLastTurn does.
      if (role === "assistant" && !compactionSummary && endedEarly(info)) this.pausedTurnUnread.add(task)
      if (role === "user" && info.noReply !== true && typeof info.id === "string") this.newestPrompts.set(sessionID, info.id)
      const answersNewest = typeof info.parentID !== "string" || (this.newestPrompts.get(sessionID) ?? info.parentID) === info.parentID
      const parts = info.id !== undefined && this.toolCallSteps.get(sessionID) === info.id ? [{ type: "tool" }] : []
      if (role === "assistant" && !compactionSummary && answersNewest && (info.error ? isAbortError(info.error) : !isUnfinishedStep({ info, parts }))) {
        this.unsettledTurnSessions.delete(sessionID)
      } else if (!compactionSummary && !(role === "user" && info.noReply === true)) this.unsettledTurnSessions.add(sessionID)
      if (TERMINAL_BACKGROUND_TASK_STATUSES.has(task.status)) {
        this.observeDirectChildMessage(task, sessionID, info)
        return
      }
      if (role !== "assistant") return
      if (task.status !== "running") return
      // The run in progress reports this answer; a later event for it must not start another run.
      if (typeof info.parentID === "string") this.forgetAnsweredPrompts(task, info.parentID)
      const created = isRecord(info.time) ? info.time.created : undefined
      const outputSince = taskOutputSince(task)
      if (outputSince !== undefined && typeof created === "number" && created < outputSince) return

      const assistantError = info.error
      if (!assistantError) {
        if (!compactionSummary && typeof info.parentID === "string" && info.finish && !endedEarly(info) && !isUnfinishedStep({ info, parts })) {
          task.answeredPrompts = (task.answeredPrompts ?? new Set<string>()).add(info.parentID)
        }
        return
      }

      if (compactionSummary || hasRuntimeFallbackRecoveryOwner()) return
      const errorInfo = {
        name: extractErrorName(assistantError),
        message: extractErrorMessage(assistantError),
        statusCode: extractErrorStatusCode(assistantError),
      }
      void this.tryFallbackRetry(task, errorInfo, "message.updated").catch((error) => {
        log("[background-agent] Error handling message.updated fallback retry:", {
          error,
          taskId: task.id,
        })
      })
    }

    if (event.type === "message.part.updated" || event.type === "message.part.delta") {
      const partInfo = resolveMessagePartInfo(props)
      const sessionID = resolveMessageEventSessionID(props)
      if (!sessionID) return
      if (event.type === "message.part.updated" && this.taskResults.observePart(sessionID, props?.part)) {
        this.onBackgroundItemsChanged?.(sessionID)
      }
      if (!isMessagePartForSession(partInfo, sessionID)) return
      const isUserPart = partInfo?.role === "user"
      const isInternalWakePart = isInternalInitiatorTextPart(partInfo, sessionID)
      const dispatchedWake = this.parentWakeNotifier.getLegacyDispatchedParentWake(sessionID)
      const holdDispatchedWakeForTextDelta = this.shouldHoldDispatchedParentWakeForTextDelta(
        event.type,
        partInfo,
        sessionID,
        dispatchedWake,
      )
      const hasParentWakeOutput =
        hasOutputSignalFromPart(partInfo, sessionID) &&
        !isUserPart &&
        !isInternalWakePart &&
        !holdDispatchedWakeForTextDelta
      if (hasParentWakeOutput) {
        this.clearDispatchedParentWake(sessionID)
      }
      if (!isUserPart && !isInternalWakePart && !holdDispatchedWakeForTextDelta) {
        this.parentWakeNotifier.recordParentSessionActivity(sessionID)
      }

      const resolved = this.resolveTaskAttemptBySession(sessionID)
      if (!resolved?.isCurrent) return

      const { task } = resolved

      if (hasParentWakeOutput) {
        this.markSessionOutputObserved(sessionID)
      }

      // Clear any pending idle deferral timer since the task is still active
      const existingTimer = this.idleDeferralTimers.get(task.id)
      if (existingTimer) {
        clearTimeout(existingTimer)
        this.idleDeferralTimers.delete(task.id)
      }

      if (!task.progress) {
        task.progress = {
          toolCalls: 0,
          lastUpdate: partInfo?.activityTime ?? new Date(),
        }
      }
      task.progress.lastUpdate = partInfo?.activityTime ?? new Date()

      if (isRecord(props?.part) && typeof props.part.messageID === "string" && isOpenToolCall(props.part)) {
        this.toolCallSteps.set(sessionID, props.part.messageID)
      }

      if (partInfo?.type === "tool" || partInfo?.tool) {
        const copiedFromParent =
          task.ownMessagesSince !== undefined &&
          partInfo.state?.startedAt !== undefined &&
          partInfo.state.startedAt < task.ownMessagesSince
        if (copiedFromParent) return

        const countedToolPartIDs = task.progress.countedToolPartIDs ?? new Set<string>()
        const shouldCountToolCall =
          !partInfo.id || partInfo.state?.status !== "running" || !countedToolPartIDs.has(partInfo.id)

        if (!shouldCountToolCall) {
          return
        }

        if (partInfo.id && partInfo.state?.status === "running") {
          countedToolPartIDs.add(partInfo.id)
          task.progress.countedToolPartIDs = countedToolPartIDs
        }

        task.progress.toolCalls += 1
        task.progress.lastTool = partInfo.tool
        const circuitBreaker = this.cachedCircuitBreakerSettings ?? resolveCircuitBreakerSettings(this.config)
        this.cachedCircuitBreakerSettings = circuitBreaker
        if (partInfo.tool) {
          const toolInput = partInfo.state?.input ?? partInfo.input
          task.progress.toolCallWindow = recordToolCall(
            task.progress.toolCallWindow,
            partInfo.tool,
            circuitBreaker,
            toolInput,
          )

          if (circuitBreaker.enabled) {
            const loopDetection = detectRepetitiveToolUse(task.progress.toolCallWindow)
            if (loopDetection.triggered) {
              log("[background-agent] Circuit breaker: consecutive tool usage detected", {
                taskId: task.id,
                agent: task.agent,
                sessionID,
                toolName: loopDetection.toolName,
                repeatedCount: loopDetection.repeatedCount,
              })
              void this.cancelTask(task.id, {
                source: "circuit-breaker",
                reason: `Subagent called ${loopDetection.toolName} ${loopDetection.repeatedCount} consecutive times (threshold: ${circuitBreaker.consecutiveThreshold}). This usually indicates an infinite loop. The task was automatically cancelled to prevent excessive token usage.`,
              })
              return
            }
          }
        }

        const maxToolCalls = circuitBreaker.maxToolCalls
        if (task.progress.toolCalls >= maxToolCalls) {
          log("[background-agent] Circuit breaker: tool call limit reached", {
            taskId: task.id,
            toolCalls: task.progress.toolCalls,
            maxToolCalls,
            agent: task.agent,
            sessionID,
          })
          void this.cancelTask(task.id, {
            source: "circuit-breaker",
            reason: `Subagent exceeded maximum tool call limit (${maxToolCalls}). This usually indicates an infinite loop. The task was automatically cancelled to prevent excessive token usage.`,
          })
        }
      }
    }

    if (event.type === "todo.updated") {
      const sessionID = resolveSessionEventID(props)
      const todos = Array.isArray(props?.todos) ? props.todos : undefined
      if (!sessionID || !todos) return

      const hasIncompleteTodos = todos.some((todo) => {
        if (!todo || typeof todo !== "object") return false
        const status = (todo as { status?: unknown }).status
        return status !== "completed" && status !== "cancelled"
      })
      this.observedIncompleteTodosBySession.set(sessionID, hasIncompleteTodos)
      return
    }

    if (event.type === "session.idle") {
      if (!props || typeof props !== "object") return
      const sessionID = resolveSessionEventID(props)
      if (sessionID && (this.notificationQueueByParent.has(sessionID) || this.parentWakeNotifier.getPendingParentWakes().has(sessionID) ||
        this.parentWakeNotifier.hasRunReceipts(sessionID))) {
        void this.enqueueNotificationForParent(sessionID, () => this.flushPendingParentWake(sessionID)).catch(
          (error) => {
            log("[background-agent] Failed to flush pending parent wake:", { sessionID, error })
          },
        )
      }
      handleSessionIdleBackgroundEvent({
        properties: props as Record<string, unknown>,
        findBySession: (id) => {
          const resolved = this.resolveTaskAttemptBySession(id)
          if (!resolved?.isCurrent) return undefined
          const candidate = this.directChildTurns.get(resolved.task)
          if (candidate && candidate.previousRunId === resolved.task.runId) candidate.idleObserved = true
          return resolved.task
        },
        idleDeferralTimers: this.idleDeferralTimers,
        completionHeldForPoll: (id) => this.completionHeldForPoll(id),
        validateSessionHasOutput: (id, outputSince) => this.validateSessionHasOutput(id, outputSince),
        checkSessionTodos: (id) => this.checkSessionTodos(id),
        tryCompleteTask: (task, source) => this.tryCompleteTask(task, source),
        emitIdleEvent: (sessionID) => this.handleEvent({ type: "session.idle", properties: { sessionID } }),
      })
    }

    if (event.type === "session.error") {
      const sessionID = resolveSessionEventID(props)
      if (!sessionID) return

      const resolved = this.resolveTaskAttemptBySession(sessionID)
      if (this.parentWakeNotifier.hasRunReceipts(sessionID)) {
        void this.enqueueNotificationForParent(sessionID, () => this.flushPendingParentWake(sessionID)).catch((error: unknown) => {
          log("[background-agent] Failed to reconcile parent receipt on session error:", { sessionID, error })
        })
      }
      if (this.parentWakeNotifier.getLegacyDispatchedParentWake(sessionID) || !resolved?.isCurrent) {
        void this.requeueDispatchedParentWake(sessionID, "session.error")
          .then(() => {
            this.clearParentWakeTextDeltaBuffers(sessionID)
          })
          .catch((error) => {
            log("[background-agent] Failed to requeue dispatched parent wake:", { sessionID, error })
          })
        return
      }

      const { task } = resolved
      if (task.status !== "running") return

      const errorObj = props?.error as { name?: string; message?: string } | undefined
      const errorName = errorObj?.name
      const errorMessage = props ? getSessionErrorMessage(props) : undefined

      // session.error has no prompt ID. An opaque error just after a wake started a
      // reply is not enough evidence to fail the child that owns this session.
      if (errorName === "UnknownError" && (!errorMessage || errorMessage === errorName) &&
        this.parentWakeNotifier.hasRecentRunReplyDispatch(sessionID)) return

      const errorInfo = { name: errorName, message: errorMessage, statusCode: extractErrorStatusCode(errorObj) }
      void this.handleSessionErrorEvent({
        event,
        errorInfo,
        errorMessage,
        errorName,
        task,
        // Asked now: runtime-fallback may decide only once the turn goes on with its next step.
        ofSummary: this.isSummaryError(sessionID, errorObj),
      }).catch((error) => {
        log("[background-agent] Error handling session.error event:", {
          error,
          taskId: task.id,
        })
      })
      return
    }

    if (event.type === "session.deleted") {
      const sessionID = resolveSessionEventID(props)
      if (!sessionID) return
      void this.taskRecovery.forget(sessionID)
      this.clearSessionOutputObserved(sessionID)
      forgetPersonStop(sessionID)
      this.parentWakeSettledListeners.delete(sessionID)
      this.clearSessionTodoObservation(sessionID)

      const tasksToCancel = new Map<string, BackgroundTask>()
      const directTask = this.resolveTaskAttemptBySession(sessionID)
      if (directTask?.isCurrent) {
        tasksToCancel.set(directTask.task.id, directTask.task)
      }
      for (const descendant of this.getAllDescendantTasks(sessionID)) {
        tasksToCancel.set(descendant.id, descendant)
      }

      this.pendingNotifications.delete(sessionID)

      if (tasksToCancel.size === 0) {
        this.clearTaskHistoryWhenParentTasksGone(sessionID)
        clearSessionAgent(sessionID)
        return
      }

      const parentSessionsToClear = new Set<string>()

      const deletedSessionIDs = new Set<string>([sessionID])
      for (const task of tasksToCancel.values()) {
        if (task.sessionId) {
          deletedSessionIDs.add(task.sessionId)
        }
      }

      for (const task of tasksToCancel.values()) {
        parentSessionsToClear.add(task.parentSessionId)

        if (task.status === "running" || task.status === "pending") {
          void this.cancelTask(task.id, {
            source: "session.deleted",
            reason: "Session deleted",
          })
            .then(() => {
              if (deletedSessionIDs.has(task.parentSessionId)) {
                this.pendingNotifications.delete(task.parentSessionId)
              }
            })
            .catch((err) => {
              if (deletedSessionIDs.has(task.parentSessionId)) {
                this.pendingNotifications.delete(task.parentSessionId)
              }
              log("[background-agent] Failed to cancel task on session.deleted:", { taskId: task.id, error: err })
            })
        }
      }

      for (const parentSessionID of parentSessionsToClear) {
        this.clearTaskHistoryWhenParentTasksGone(parentSessionID)
      }

      this.rootDescendantCounts.delete(sessionID)
      clearDelegatedChildSessionBootstrap(sessionID)
      clearSessionAgent(sessionID)
      SessionCategoryRegistry.remove(sessionID)
    }

    if (event.type === "session.status") {
      const sessionID = resolveSessionEventID(props)
      const status = props?.status as { type?: string; message?: string } | undefined
      if (!sessionID || !status?.type) return

      if (status.type === "idle") {
        this.handleEvent({ type: "session.idle", properties: { sessionID } })
        return
      }

      if (status.type !== "retry") return

      const resolved = this.resolveTaskAttemptBySession(sessionID)
      if (!resolved?.isCurrent) return

      const { task } = resolved
      if (task.status !== "running") return

      // A step's retry comes after its message, which takes the summary's place.
      if (this.openSummaries.has(sessionID)) return
      const errorMessage = typeof status.message === "string" ? status.message : undefined
      const errorInfo = { name: "SessionRetry", message: errorMessage }
      void this.tryFallbackRetry(task, errorInfo, "session.status").catch((error) => {
        log("[background-agent] Error handling session.status fallback retry:", {
          error,
          taskId: task.id,
        })
      })
    }
  }

  /**
   * Ends a run whose child's pause is gone although nothing took its turn up after `step`. Status, history and work of its
   * own are read again first: a change or a failed read leaves the run open and starts its wait over. The run's prompt is
   * remembered before those reads, so a next step seen while they run keeps the run open, and one that comes after the end
   * is tracked as the child's next run. The child is idle and not aborted: that could only hit a prompt that has just arrived.
   */
  private async interruptNotResumed(
    task: BackgroundTask, sessionID: string, pausedAt: number, seen: ChildHistory, step: ChildHistoryMessage, isCurrent: () => boolean,
  ): Promise<void> {
    const promptID = step.info?.parentID
    const at = step.info?.time?.created ?? 0
    const prompt: DirectPrompt = {
      created: seen.messages.find((message) => message.info?.id === promptID)?.info?.time?.created ?? at,
      waited: {},
      cutOff: { at, finished: isFinishedStep(step.info ?? {}) },
    }
    if (promptID !== undefined) this.rememberDirectPrompt(task, promptID, prompt)
    const wentOn = await this.sawNotResumedGoOn(task, sessionID, seen)
    // Without a prompt to remember, a late answer could not be told from another one.
    const remembered = promptID !== undefined && this.directPrompts.get(task)?.get(promptID) === prompt
    if (isCurrent() && remembered && wentOn === undefined) {
      await this.interruptTaskFromAsyncPromptFailure(task, notResumedError(pausedAt), "unpaused child that did not go on", { abort: false })
      return
    }
    if (remembered) this.directPrompts.get(task)?.delete(promptID)
    if (!isCurrent()) return
    resetTurnWaits(task)
    log("[background-agent] An unpaused child that did not go on is not given up, its wait starts over:", {
      taskId: task.id, sessionID, reason: wentOn ?? "its next step was stored",
    })
  }

  /** What says that a child that stayed idle may go on after all, read anew, the history after the status; undefined when nothing does. */
  private async sawNotResumedGoOn(task: BackgroundTask, sessionID: string, seen: ChildHistory): Promise<string | undefined> {
    const statuses = await this.readSessionStatuses()
    if (!statuses) return "its status could not be read"
    const status = statuses[sessionID]
    if (status && isActiveSessionStatus(status.type)) return "it runs"
    if (readChildPause(status, task.parentSessionId)) return "it is paused again"
    const history = await this.readChildHistory(sessionID)
    if (history === "unreadable") return "its history could not be read"
    if (idleProgress(history.messages).mark !== idleProgress(seen.messages).mark) return "its history changed"
    return this.hasOwnWork(sessionID) ? "it has work of its own" : undefined
  }

  private async interruptTaskFromAsyncPromptFailure(
    task: BackgroundTask,
    errorMessage: string,
    reason: string,
    { abort = true }: { readonly abort?: boolean } = {},
  ): Promise<void> {
    if (task.sessionId && this.resumeHandoffs.has(task.sessionId)) return
    // Reserve a notification-preparation slot for the parent BEFORE flipping the
    // child to a terminal status, for the same reason as the completion path: the
    // status flip drops the child from hasActiveChildTasks() immediately, but the
    // parent wake is not queued until after the awaited session abort below. The
    // notification queue takes over this count when it receives the prepared result.
    const notificationParentSessionID = task.parentSessionId
    using preparation = this.trackNotificationPreparation(notificationParentSessionID)
    const wasPending = task.status === "pending"

    if (task.currentAttemptID) {
      finalizeAttempt(task, task.currentAttemptID, "interrupt", errorMessage)
    } else {
      task.status = "interrupt"
      task.error = errorMessage
      task.completedAt = new Date()
    }

    // A continuation that still waits is not counted.
    if (!wasPending && task.rootSessionId) {
      this.unregisterRootDescendant(task.rootSessionId)
    }
    this.taskHistory.record(task.parentSessionId, {
      id: task.id,
      sessionID: task.sessionId,
      agent: task.agent,
      description: task.description,
      status: "interrupt",
      category: task.category,
      startedAt: task.startedAt,
      completedAt: task.completedAt,
    })

    if (task.concurrencyKey) {
      this.concurrencyManager.release(task.concurrencyKey)
      task.concurrencyKey = undefined
    }

    const completionTimer = this.completionTimers.get(task.id)
    if (completionTimer) {
      clearTimeout(completionTimer)
      this.completionTimers.delete(task.id)
    }

    const idleTimer = this.idleDeferralTimers.get(task.id)
    if (idleTimer) {
      clearTimeout(idleTimer)
      this.idleDeferralTimers.delete(task.id)
    }

    this.cleanupPendingByParent(task)
    this.clearNotificationsForTask(task.id)
    removeTaskToastTracking(task.id)
    this.scheduleTaskRemoval(task.id)

    const notice = this.captureTaskNotice(task)
    if (task.sessionId) {
      clearDelegatedChildSessionBootstrap(task.sessionId)
      SessionCategoryRegistry.remove(task.sessionId)
      if (abort) await this.abortSessionWithLogging(task.sessionId, `${reason} cleanup`)
    }

    this.updateBackgroundTaskMarker(notice.task.parentSessionId)
    this.markForNotification(notice.task)
    this.enqueueTaskNotice(task, notice)
      .catch((err) => {
        log("[background-agent] Failed to notify on async prompt failure:", { taskId: task.id, error: err })
      })
      .finally(() => this.updateBackgroundTaskMarker(notificationParentSessionID))
  }

  /** Whether a `session.error` is the one the newest summary fails on. A later one before the next step is the turn's own. */
  private isSummaryError(sessionID: string, error: unknown): boolean {
    const summary = this.openSummaries.get(sessionID)
    if (!summary) return false
    return !summary.error || (extractErrorName(error) === extractErrorName(summary.error) &&
      extractErrorMessage(error) === extractErrorMessage(summary.error))
  }

  private async handleSessionErrorEvent(args: {
    event: Event
    task: BackgroundTask
    ofSummary: boolean
    errorInfo: { name?: string; message?: string; statusCode?: number }
    errorName: string | undefined
    errorMessage: string | undefined
  }): Promise<void> {
    const { task, ofSummary, errorInfo, errorMessage, errorName } = args

    if (!task.fallbackChain && task.sessionId) {
      const sessionFallbackChain = this.modelFallbackControllerAccessor?.getSessionFallbackChain(task.sessionId)
      if (sessionFallbackChain?.length) {
        task.fallbackChain = sessionFallbackChain
      }
    }

    if (isAgentNotFoundError({ message: errorInfo.message ?? "" })) {
      log("[background-agent] Handling async agent-not-found session.error:", {
        taskId: task.id,
        errorMessage: errorInfo.message?.slice(0, 100),
      })
      await this.interruptTaskFromAsyncPromptFailure(
        task,
        `Agent "${task.agent}" not found. Make sure the agent is registered in your opencode.json or provided by a plugin.`,
        "agent-not-found session.error",
      )
      return
    }

    const recoverDeclined = async () => {
      if (!ofSummary) return this.recoverDeclinedSessionError(task, errorInfo, errorName, errorMessage)
      log("[background-agent] session.error of a compaction summary; the child's turn decides:", {
        taskId: task.id, sessionID: task.sessionId, errorName, errorMessage: errorMessage?.slice(0, 200),
      })
    }

    // runtime-fallback retries inside this session, so a replacement session or a terminal error here
    // would leave its generation running unobserved. It decides first; only a declined recovery falls through.
    const runtimeFallbackDecision = awaitRuntimeFallbackRecoveryDecision(args.event)
    if (runtimeFallbackDecision) {
      const sessionID = task.sessionId
      const attemptID = task.currentAttemptID
      const decision = await runtimeFallbackDecision
      const isSameAttempt = () =>
        task.status === "running" && task.sessionId === sessionID && task.currentAttemptID === attemptID
      if (!isSameAttempt()) return
      if (decision === "timed-out") {
        // A timeout is not a refusal. Keep listening: a late `declined` still ends the task with this error.
        void awaitLateRuntimeFallbackRecoveryDecision(args.event)?.then(async (lateDecision) => {
          if (lateDecision !== "declined" || !isSameAttempt()) return
          await recoverDeclined()
        })
      }
      if (decision !== "declined") {
        resetTurnWaits(task)
        log("[background-agent] session.error recovery not declined by runtime-fallback; keeping task running:", {
          taskId: task.id,
          decision,
          sessionID: task.sessionId,
          errorName,
          errorMessage: errorMessage?.slice(0, 200),
        })
        return
      }
    }

    await recoverDeclined()
  }

  private async recoverDeclinedSessionError(
    task: BackgroundTask,
    errorInfo: { name?: string; message?: string; statusCode?: number },
    errorName: string | undefined,
    errorMessage: string | undefined,
  ): Promise<void> {
    const { sessionId, runId, currentAttemptID } = task
    const isCurrent = () => this.tasks.get(task.id) === task && task.status === "running" &&
      (sessionId === undefined || !this.resumeHandoffs.has(sessionId)) &&
      task.sessionId === sessionId && task.runId === runId && task.currentAttemptID === currentAttemptID
    if (await this.tryFallbackRetry(task, errorInfo, "session.error")) {
      return
    }
    if (!isCurrent()) return

    const errorMsg = errorMessage ?? "Session error"
    const canRetry =
      shouldRetryError(errorInfo) &&
      !!task.fallbackChain &&
      hasMoreFallbacks(task.fallbackChain, task.attemptCount ?? 0)
    log("[background-agent] Session error - no retry:", {
      taskId: task.id,
      errorName,
      errorMessage: errorMsg?.slice(0, 100),
      hasFallbackChain: !!task.fallbackChain,
      canRetry,
    })

    if (sessionId) {
      const sessionStillAlive = await this.verifySessionExists(sessionId)
      if (!isCurrent()) return
      if (sessionStillAlive && !isTerminalSessionError(errorInfo)) {
        this.logger("[background-agent] session.error received but session still alive, treating as transient:", {
          taskId: task.id,
          sessionId,
          errorMessage: errorMsg?.slice(0, 200),
        })
        return
      }
      if (sessionStillAlive && isTerminalSessionError(errorInfo)) {
        this.logger(
          "[background-agent] Finalizing task after terminal session.error (session shell alive but will never produce output):",
          {
            taskId: task.id,
            sessionId,
            errorName,
            errorMessage: errorMsg?.slice(0, 200),
          },
        )
      }
    }

    if (task.currentAttemptID) {
      finalizeAttempt(task, task.currentAttemptID, "error", errorMsg)
    } else {
      task.status = "error"
      task.error = errorMsg
      task.completedAt = new Date()
    }
    if (task.rootSessionId) {
      this.unregisterRootDescendant(task.rootSessionId)
    }
    this.taskHistory.record(task.parentSessionId, {
      id: task.id,
      sessionID: task.sessionId,
      agent: task.agent,
      description: task.description,
      status: "error",
      category: task.category,
      startedAt: task.startedAt,
      completedAt: task.completedAt,
    })

    if (task.concurrencyKey) {
      this.concurrencyManager.release(task.concurrencyKey)
      task.concurrencyKey = undefined
    }

    const completionTimer = this.completionTimers.get(task.id)
    if (completionTimer) {
      clearTimeout(completionTimer)
      this.completionTimers.delete(task.id)
    }

    const idleTimer = this.idleDeferralTimers.get(task.id)
    if (idleTimer) {
      clearTimeout(idleTimer)
      this.idleDeferralTimers.delete(task.id)
    }

    this.cleanupPendingByParent(task)
    this.clearNotificationsForTask(task.id)
    const toastManager = getTaskToastManager()
    if (toastManager) {
      toastManager.removeTask(task.id)
    }
    this.scheduleTaskRemoval(task.id)
    if (task.sessionId) {
      clearDelegatedChildSessionBootstrap(task.sessionId)
      SessionCategoryRegistry.remove(task.sessionId)
    }

    // Update continuation marker for CLI run mode
    if (task.parentSessionId) {
      this.updateBackgroundTaskMarker(task.parentSessionId)
    }

    this.markForNotification(task)
    this.enqueueTaskNotice(task).catch((err) => {
      log("[background-agent] Error in notifyParentSession for errored task:", { taskId: task.id, error: err })
    })
  }

  private async tryFallbackRetry(
    task: BackgroundTask,
    errorInfo: { name?: string; message?: string; statusCode?: number },
    source: string,
  ): Promise<boolean> {
    if (task.sessionId && this.resumeHandoffs.has(task.sessionId)) return false
    if (this.shutdownTriggered || !this.taskRecovery.owns(task.sessionId)) return false
    const previousSessionID = task.sessionId
    let retryingNotification: string | undefined
    let preparation: Disposable | undefined
    const result = tryFallbackRetry({
      task,
      errorInfo,
      source,
      concurrencyManager: this.concurrencyManager,
      client: this.client,
      idleDeferralTimers: this.idleDeferralTimers,
      queuesByKey: this.queuesByKey,
      processKey: (key: string) => this.processKey(key),
      onRetrying: ({ task, source }) => {
        preparation = this.trackNotificationPreparation(task.parentSessionId)
        const currentAttempt = getCurrentAttempt(task)
        const previousAttempt = getPreviousAttempt(task, currentAttempt?.attemptId)
        retryingNotification = childNotice({ id: task.id, description: task.description }, "queued again on a fallback model", [
          ["found_by", source], ["next_model", formatAttemptModelSummary(currentAttempt)],
          ["failed_session", previousAttempt?.sessionId], ["failed_model", formatAttemptModelSummary(previousAttempt)],
          ["error", previousAttempt?.error, 1000],
        ], "")
      },
    })
    try {
      const retried = await result
      if (retried && retryingNotification) {
        const parentPromptContext = await this.resolveParentWakePromptContext(task)
        this.queuePendingParentWake(
          task.parentSessionId,
          retryingNotification,
          parentPromptContext,
          false,
          PENDING_PARENT_WAKE_DEBOUNCE_MS,
        )
      }
      if (retried && previousSessionID) {
        this.clearSessionOutputObserved(previousSessionID)
        this.clearSessionTodoObservation(previousSessionID)
        clearDelegatedChildSessionBootstrap(previousSessionID)
        subagentSessions.delete(previousSessionID)
      }
      return retried
    } finally {
      preparation?.[Symbol.dispose]()
    }
  }

  /**
   * Tells the parent that its child was paused, runs again or is silent: not a result, so it never counts toward completion.
   * `since` is when there was this to tell: a process that takes the child over finds an old pause anew.
   */
  private async queueChildStateNotice(task: BackgroundTask, notification: string, shouldReply: boolean, since?: number): Promise<void> {
    const queue = await this.prepareChildStateNotice(task, shouldReply)
    queue(notification, since)
  }

  private async prepareChildStateNotice(
    task: BackgroundTask,
    shouldReply: boolean,
    signal?: AbortSignal,
  ): Promise<(notification: string, since?: number) => void> {
    if (!this.enableParentSessionNotifications || task.analysis) return () => {}
    const parentPromptContext = await this.resolveParentWakePromptContext(task, signal)
    return (notification, since) =>
      this.queuePendingParentWake(task.parentSessionId, notification, parentPromptContext, shouldReply, PENDING_PARENT_WAKE_DEBOUNCE_MS, undefined, since)
  }

  markForNotification(task: BackgroundTask): void {
    const queue = this.notifications.get(task.parentSessionId) ?? []
    queue.push({ ...task })
    this.notifications.set(task.parentSessionId, queue)
  }

  getPendingNotifications(sessionID: string): BackgroundTask[] {
    return this.notifications.get(sessionID) ?? []
  }

  clearNotifications(sessionID: string): void {
    this.notifications.delete(sessionID)
  }

  /**
   * Wakes a session with a notice that is not about one of this manager's tasks (a background bash command's exit),
   * through the same queue, dedupe and prompt gate as task notices, on the session's current agent and model.
   */
  async queueSessionNotice(sessionID: string, notification: string, shouldReply = true): Promise<void> {
    if (!this.enableParentSessionNotifications) return
    using ownerWork = this.reserveOwnerWork?.()
    await this.prepareSessionNotice(sessionID, notification, shouldReply)
  }

  private async prepareSessionNotice(sessionID: string, notification: string, shouldReply: boolean, recoverDisplaced?: true, sentAgain?: true): Promise<void> {
    using preparation = this.trackNotificationPreparation(sessionID)
    const promptContext = await this.resolveParentWakePromptContext({ id: sessionID, parentSessionId: sessionID })
    if (this.shutdownTriggered) return
    this.queuePendingParentWake(sessionID, notification, promptContext, shouldReply, PENDING_PARENT_WAKE_DEBOUNCE_MS, recoverDisplaced,
      sentAgain && 0, sentAgain)
  }

  recoverInterruptedTaskRuns(parentSessionID: string): Promise<void> {
    return this.enableParentSessionNotifications ? this.taskRunRecovery.recover(parentSessionID) : Promise.resolve()
  }

  private async beginDurableRun(task: BackgroundTask): Promise<void> {
    if (!this.enableParentSessionNotifications || !task.runId) return
    const owner = await this.taskRecovery.ownerIdentity()
    if (!this.shutdownTriggered) this.taskRunRecovery.start(task, owner)
  }

  queuePendingNotification(sessionID: string | undefined, notification: string): void {
    if (!sessionID || this.shutdownTriggered) return
    using ownerWork = this.reserveOwnerWork?.()
    const existingNotifications = this.pendingNotifications.get(sessionID) ?? []
    existingNotifications.push(notification)
    this.pendingNotifications.set(sessionID, existingNotifications)
  }

  injectPendingNotificationsIntoChatMessage(
    _output: { parts: Array<{ type: string; text?: string; [key: string]: unknown }> },
    sessionID: string,
  ): void {
    const pendingNotifications = this.pendingNotifications.get(sessionID)
    if (!pendingNotifications || pendingNotifications.length === 0) {
      return
    }

    const notificationContent = pendingNotifications.join("\n\n")
    this.queuePendingParentWake(sessionID, notificationContent, {}, false, PENDING_PARENT_WAKE_DEBOUNCE_MS)
    this.pendingNotifications.delete(sessionID)
  }

  /**
   * A child's newest messages, read once for everything a poll decides about it. The whole history is read when they
   * hold no assistant turn (a compaction summary is none), because the last turn and the prompts waiting behind it are read back to the newest one.
   * A resumed child's earlier run is left out.
   */
  private async readChildHistory(sessionID: string, options: { readonly whole?: boolean } = {}): Promise<ChildHistory | "unreadable"> {
    const all = await this.readChildMessages(sessionID, options.whole ? undefined : CHILD_HISTORY_WINDOW)
    if (all === "unreadable") return all
    const earlier = this.findBySession(sessionID)?.earlierMessages
    const messages = earlier ? messagesOfRun(all, earlier) : all
    // A read that reaches back to an earlier run holds all of this one.
    const complete = options.whole === true || all.length < CHILD_HISTORY_WINDOW || messages.length < all.length
    // readLastTurn skips compaction summaries, so a window whose only assistant messages are summaries holds no turn.
    if (!complete && !messages.some((message) => message.info?.role === "assistant" && !isCompaction(message))) {
      return this.readWholeChildHistory(sessionID, messages)
    }
    return { messages, complete }
  }

  /** How the last turn of a paused child's current run stands, which the pause keeps the parent from hearing about. */
  private async readPausedTurn(task: BackgroundTask, sessionID: string): Promise<LastTurn | undefined | "unreadable"> {
    const history = await this.readChildHistory(sessionID)
    if (history === "unreadable") return history
    return readLastTurn(history.messages, { since: taskOutputSince(task), apart: this.directPrompts.get(task) })
  }

  /** Reads a child's whole history once, then again only when its newest messages are others or an event changes one. */
  private async readWholeChildHistory(sessionID: string, newestMessages: ChildHistory["messages"]): Promise<ChildHistory | "unreadable"> {
    const task = this.findBySession(sessionID)
    const newest = newestMessages.map((message) => message.info?.id).join()
    const known = task && this.wholeHistories.get(task)
    if (known?.newest === newest) return known.history
    const read = { newest, history: this.readChildHistory(sessionID, { whole: true }) }
    if (task) this.wholeHistories.set(task, read)
    const history = await read.history
    if (task && history === "unreadable" && this.wholeHistories.get(task) === read) this.wholeHistories.delete(task)
    return history
  }

  /** The newest `limit` messages of a child's session, or all of them. */
  private async readChildMessages(sessionID: string, limit?: number): Promise<readonly ChildHistoryMessage[] | "unreadable"> {
    try {
      const response = await messagesInDirectory(
        this.client,
        { path: { id: sessionID }, ...(limit !== undefined && { query: { limit } }) },
        this.directory,
      )
      if (isRecord(response) && response.error) return "unreadable"
      const messages = normalizeSDKResponse(response, [] as ChildHistoryMessage[], {
        preferResponseOnMissingData: true,
      })
      return Array.isArray(messages) ? messages : "unreadable"
    } catch (error) {
      log("[background-agent] Could not read a child's history:", { sessionID, error })
      return "unreadable"
    }
  }

  /**
   * Ends the wait once a step of the child has ended whole since it began. A step whose stream broke carries a `retry`
   * part. "unreadable" when the history does not say.
   */
  private async endFailedStepWait(task: BackgroundTask, sessionID: string): Promise<"unreadable" | undefined> {
    const wait = task.failedStepWait
    if (!wait) return
    const messages = await this.readChildMessages(sessionID, 5)
    if (messages === "unreadable") return messages
    if (task.failedStepWait !== wait || !messages.some(({ info, parts }) =>
      info?.role === "assistant" && !!info.finish && !info.error && (info.time?.completed ?? 0) > wait.since &&
      !parts?.some((part) => part.type === "retry"))) return
    task.failedStepWait = undefined
    if (wait.told) await this.queueChildStateNotice(task, childResumedNotice(task, wait.since), false)
  }

  /**
   * Validates that a session has actual assistant/tool output before marking complete.
   * Prevents premature completion when session.idle fires before agent responds. A fork child's session starts with
   * its parent's copied output and a resumed child's holds its earlier run, so `outputSince` (`taskOutputSince`)
   * counts only messages created from then on.
   */
  private async validateSessionHasOutput(sessionID: string, outputSince?: number, read?: ChildHistory): Promise<boolean> {
    // The replayed copy of a fork's parent and a resumed child's earlier run fill this cache too, so both read their own messages.
    if (outputSince === undefined && this.observedOutputSessions.has(sessionID)) {
      return true
    }

    const history = read ?? (await this.readChildHistory(sessionID))
    if (history === "unreadable") {
      // The poll goes on to read the last turn, which waits for a readable history; session.idle leaves it to the poll.
      this.unsettledTurnSessions.add(sessionID)
      return true
    }
    const task = this.findBySession(sessionID)
    const apart = task && this.directPrompts.get(task)
    if (isUnsettled(readLastTurn(history.messages, { ignoreAborts: true, apart }))) this.unsettledTurnSessions.add(sessionID)
    else this.unsettledTurnSessions.delete(sessionID)
    if (outputSince !== undefined && this.outputSeenSince.get(sessionID) === outputSince) return true
    if (this.historyShowsOutput(sessionID, history.messages, outputSince)) return true
    // The output may be older than the newest messages, if they all are empty or errored turns of the same run.
    const reachesRunStart =
      outputSince !== undefined && history.messages.some((message) => (message.info?.time?.created ?? Infinity) < outputSince)
    if (history.complete || reachesRunStart) return false
    const whole = await this.readWholeChildHistory(sessionID, history.messages)
    return whole === "unreadable" || this.historyShowsOutput(sessionID, whole.messages, outputSince)
  }

  /** Whether the messages show output: of the run since `outputSince`, or of the session without it. */
  private historyShowsOutput(sessionID: string, all: ChildHistory["messages"], outputSince: number | undefined): boolean {
    const messages =
      outputSince === undefined
        ? all
        : all.filter((message) => (message.info?.time?.created ?? 0) >= outputSince)

    // Check for at least one assistant or tool message
    const hasAssistantOrToolMessage = messages.some(
      (m: { info?: { role?: string } }) => m.info?.role === "assistant" || m.info?.role === "tool",
    )

    if (!hasAssistantOrToolMessage) {
      log("[background-agent] No assistant/tool messages found in session:", sessionID)
      return false
    }

    // A fork's or resumed run's own turn that finished counts even without text: its notice then reports that it has no
    // answer. One that was aborted did not finish; without content it is left to end on the abort.
    if (
      outputSince !== undefined &&
      messages.some(
        (m) =>
          m.info?.role === "assistant" &&
          !isAbortError(m.info.error) &&
          (m.info.finish !== undefined || m.info.time?.completed !== undefined),
      )
    ) {
      return true
    }

    // OpenCode API uses different part types than Anthropic's API:
    // - "reasoning" with .text property (thinking/reasoning content)
    // - "tool" with .state.output property (tool call results)
    // - "text" with .text property (final text output)
    // - "step-start"/"step-finish" (metadata, no content)
    const hasContent = messages.some((m) => {
      if (m.info?.role !== "assistant" && m.info?.role !== "tool") return false
      const parts = m.parts ?? []
      return parts.some(
        (p: { readonly type?: string; readonly text?: string; readonly content?: string | unknown[] }) =>
          // Text content (final output)
          (p.type === "text" && p.text && p.text.trim().length > 0) ||
          // Reasoning content (thinking blocks)
          (p.type === "reasoning" && p.text && p.text.trim().length > 0) ||
          // Tool calls (indicates work was done)
          p.type === "tool" ||
          // Tool results (output from executed tools) - important for tool-only tasks
          (p.type === "tool_result" &&
            p.content &&
            (typeof p.content === "string" ? p.content.trim().length > 0 : p.content.length > 0)),
      )
    })

    if (!hasContent) {
      log("[background-agent] Messages exist but no content found in session:", sessionID)
      return false
    }

    this.markSessionOutputObserved(sessionID)
    if (outputSince !== undefined) this.outputSeenSince.set(sessionID, outputSince)
    return true
  }

  /**
   * The poll, not session.idle, decides on a child that is paused or whose last turn ended on an error other than an
   * abort: it waits out OpenCode's and OMO's own retries, and never reports such a run COMPLETED.
   */
  private async completionHeldForPoll(sessionID: string): Promise<boolean> {
    // validateSessionHasOutput, which session.idle runs first, refreshed this unless events had shown the output.
    if (this.unsettledTurnSessions.has(sessionID)) return true
    // A client with no status route has never reported pauses; one that failed to answer is asked again by the poll.
    if (typeof this.client.session.status !== "function") return false
    try {
      const response = await this.client.session.status()
      if (isRecord(response) && response.error) {
        log("[background-agent] Could not read a child's pause on session.idle, left to the poll:", { sessionID })
        return true
      }
      const statuses = normalizeSDKResponse(response, {} as SessionStatusMap)
      return readChildPause(statuses[sessionID]) !== undefined
    } catch (error) {
      log("[background-agent] Could not read a child's pause on session.idle, left to the poll:", { sessionID, error })
      return true
    }
  }

  private clearNotificationsForTask(taskId: string): void {
    for (const [sessionID, tasks] of this.notifications.entries()) {
      const filtered = tasks.filter((t) => t.id !== taskId)
      if (filtered.length === 0) {
        this.notifications.delete(sessionID)
      } else {
        this.notifications.set(sessionID, filtered)
      }
    }
  }

  /**
   * Remove task from pending tracking for its parent session.
   * Cleans up the parent entry if no pending tasks remain.
   */
  private cleanupPendingByParent(task: BackgroundTask): void {
    if (!task.parentSessionId) return
    const pending = this.pendingByParent.get(task.parentSessionId)
    if (pending) {
      pending.delete(task.id)
      if (pending.size === 0) {
        this.pendingByParent.delete(task.parentSessionId)
      }
    }
  }

  private clearTaskHistoryWhenParentTasksGone(parentSessionID: string | undefined): void {
    if (!parentSessionID) return
    if (this.getTasksByParentSession(parentSessionID).length > 0) return
    this.taskHistory.clearSession(parentSessionID)
  }

  private scheduleTaskRemoval(taskId: string, rescheduleCount = 0): void {
    const existingTimer = this.completionTimers.get(taskId)
    if (existingTimer) {
      clearTimeout(existingTimer)
      this.completionTimers.delete(taskId)
    }

    const timer = setTimeout(() => {
      this.completionTimers.delete(taskId)
      const task = this.tasks.get(taskId)
      if (!task) return

      // A turn given up as not resumed may still go on, after another pause for example, and only a known task reports its answer.
      const givenUp = task.status === "interrupt" && [...(this.directPrompts.get(task)?.values() ?? [])].some(({ cutOff }) => cutOff !== undefined)
      const kept = givenUp && Date.now() - (task.completedAt?.getTime() ?? 0) < GIVEN_UP_RUN_KEPT_MS
      // Nor is a task dropped while an answer is being taken up as its next run.
      if (kept || this.directChildTurns.has(task)) {
        this.scheduleTaskRemoval(taskId, rescheduleCount)
        return
      }

      // A sync waiter is still polling this session; its detach re-arms removal.
      if (task.sessionId && this.syncAttachedSessions.has(task.sessionId)) return

      if (task.parentSessionId) {
        const siblings = this.getTasksByParentSession(task.parentSessionId)
        const runningOrPendingSiblings = siblings.filter(
          (sibling) => sibling.id !== taskId && (sibling.status === "running" || sibling.status === "pending"),
        )
        const completedAtTimestamp = task.completedAt?.getTime()
        const reachedTaskTtl = completedAtTimestamp !== undefined && Date.now() - completedAtTimestamp >= TASK_TTL_MS
        if (runningOrPendingSiblings.length > 0 && rescheduleCount < MAX_TASK_REMOVAL_RESCHEDULES && !reachedTaskTtl) {
          this.scheduleTaskRemoval(taskId, rescheduleCount + 1)
          return
        }
      }

      this.clearNotificationsForTask(taskId)
      this.removeTask(task)
      this.clearTaskHistoryWhenParentTasksGone(task.parentSessionId)
      if (task.sessionId) {
        subagentSessions.delete(task.sessionId)
        clearDelegatedChildSessionBootstrap(task.sessionId)
        SessionCategoryRegistry.remove(task.sessionId)
        void this.retireSessionRuntime(task.sessionId).catch((error: unknown) => {
          log("[background-agent] Failed to retire subagent runtime:", {
            sessionID: task.sessionId,
            error: String(error),
          })
        })
      }
      log("[background-agent] Removed completed task from memory:", taskId)
    }, this.config?.taskCleanupDelayMs ?? TASK_CLEANUP_DELAY_MS)

    this.completionTimers.set(taskId, timer)
  }

  async cancelTask(
    taskId: string,
    options?: {
      source?: string
      reason?: string
      abortSession?: boolean
      skipNotification?: boolean
      /** A person asked for it, so the notice does not ask the agent whether to retry. */
      byPerson?: true
      /** The task ran out of time, so it ends as failed, with `reason`. */
      timedOut?: true
      /** Runs once the task is cancelled for good, also when the cleanup after it then fails. */
      onCancelled?: () => void
    },
  ): Promise<boolean> {
    const task = this.tasks.get(taskId)
    if (task?.sessionId && this.resumeHandoffs.has(task.sessionId)) return false
    if (task && !this.taskRecovery.owns(task.sessionId)) return false
    if (!task || (task.status !== "running" && task.status !== "pending")) {
      return false
    }

    const source = options?.source ?? "cancel"
    const abortSession = options?.abortSession !== false
    const reason = options?.reason

    if (task.status === "pending") {
      const rawKey = this.getRawConcurrencyKeyFromTask(task)
      const key = this.concurrencyManager.getConcurrencyKey(rawKey)
      const queue = this.queuesByKey.get(key)
      if (queue) {
        const index = queue.findIndex((item) => item.task.id === taskId)
        if (index !== -1) {
          queue.splice(index, 1)
          if (queue.length === 0) {
            this.queuesByKey.delete(key)
          }
        }
      }
      this.rollbackPreStartDescendantReservation(task)
      this.concurrencyManager.cancelWaiter(rawKey, taskId)
      log("[background-agent] Cancelled pending task:", { taskId, key })
    }

    const wasRunning = task.status === "running"
    // Recorded before the abort, as a completion is: every other end of a run leaves a task alone that is not running,
    // and a prompt about to be sent to it is refused. A cancel is never taken back; an abort that fails is repeated.
    if (task.currentAttemptID) {
      finalizeAttempt(task, task.currentAttemptID, options?.timedOut ? "error" : "cancelled", reason)
    } else {
      task.status = options?.timedOut ? "error" : "cancelled"
      task.completedAt = new Date()
      if (reason) {
        task.error = reason
      }
    }
    task.stoppedByPerson = options?.byPerson
    options?.onCancelled?.()
    // A cancelled task takes no more runs: an answer to a prompt it was waiting on must not start one.
    this.directPrompts.delete(task)
    this.directChildTurns.delete(task)
    if (wasRunning && task.rootSessionId) {
      this.unregisterRootDescendant(task.rootSessionId)
    }
    this.taskHistory.record(task.parentSessionId, {
      id: task.id,
      sessionID: task.sessionId,
      agent: task.agent,
      description: task.description,
      status: task.status,
      category: task.category,
      startedAt: task.startedAt,
      completedAt: task.completedAt,
    })

    // Before the abort: an owner that ends in between must not leave a run that looks unfinished.
    this.storeCancel(task, { told: !options?.skipNotification })

    const { concurrencyKey, sessionId } = task
    task.concurrencyKey = undefined
    const stopping = wasRunning && abortSession && sessionId
      ? this.stopCancelledChild(task, sessionId, concurrencyKey)
      : undefined
    if (!stopping && concurrencyKey) this.concurrencyManager.release(concurrencyKey)

    const existingTimer = this.completionTimers.get(task.id)
    if (existingTimer) {
      clearTimeout(existingTimer)
      this.completionTimers.delete(task.id)
    }

    const idleTimer = this.idleDeferralTimers.get(task.id)
    if (idleTimer) {
      clearTimeout(idleTimer)
      this.idleDeferralTimers.delete(task.id)
    }

    removeTaskToastTracking(task.id)

    // Update continuation marker for CLI run mode
    if (task.parentSessionId) {
      this.updateBackgroundTaskMarker(task.parentSessionId)
    }

    try {
      if (options?.skipNotification) {
        this.onBackgroundItemsChanged?.(task.parentSessionId)
        this.cleanupPendingByParent(task)
        this.scheduleTaskRemoval(task.id)
        log(`[background-agent] Task cancelled via ${source} (notification skipped):`, task.id)
      } else {
        this.markForNotification(task)
        try {
          await this.enqueueTaskNotice(task)
          log(`[background-agent] Task cancelled via ${source}:`, task.id)
        } catch (err) {
          log("[background-agent] Error in notifyParentSession for cancelled task:", { taskId: task.id, error: err })
        }
      }
    } finally {
      await stopping
    }

    return true
  }

  private storeCancel(task: BackgroundTask, { told }: { readonly told: boolean }): void {
    try {
      if (!told) this.taskRunRecovery.discard(task)
      else if (this.enableParentSessionNotifications) this.taskRunRecovery.cancel(task, buildBackgroundTaskNotificationText({
        task: { id: task.id, runId: task.runId, sessionId: task.sessionId, description: task.description, status: task.status, error: task.error,
          stoppedByPerson: task.stoppedByPerson, analysis: task.analysis },
        duration: formatDuration(task.startedAt ?? new Date(), task.completedAt),
        statusText: task.status === "error" ? "ERROR" : "CANCELLED",
        allComplete: true,
        remainingCount: 0,
      }))
    } catch (error) {
      log("[background-agent] Could not store a cancel before the child's abort:", { taskId: task.id, error: String(error) })
    }
  }

  /** Aborts a cancelled task's child. What the first abort does not stop, `pollRunningTasks` aborts again. */
  private stopCancelledChild(task: BackgroundTask, sessionId: string, concurrencyKey: string | undefined): Promise<void> {
    clearDelegatedChildSessionBootstrap(sessionId)
    SessionCategoryRegistry.remove(sessionId)
    const earlier = this.stoppingChildren.get(sessionId)
    if (earlier) this.releaseStoppingChild(earlier)
    const child: StoppingChild = { task, sessionId, concurrencyKey, cancelledAt: Date.now(), tries: 0 }
    this.stoppingChildren.set(sessionId, child)
    task.childAbort = "open"
    child.running = this.abortStoppingChild(child)
    return child.running
  }

  /**
   * Only the cancelled run may be aborted, so a repeated abort first looks whether somebody has prompted the child since.
   * An abort names a session, not a turn: a prompt that arrives between that look and the abort is still hit.
   */
  private async abortStoppingChild(child: StoppingChild): Promise<void> {
    const { sessionId, task } = child
    child.tries += 1
    let over = false
    try {
      const run = child.tries === 1 ? "cancelled" : await this.runOfStoppingChild(child)
      // Another run, or its cancel, has taken this entry over during the read.
      if (this.stoppingChildren.get(sessionId) !== child) return
      if (run === "another") {
        log("[background-agent] A cancelled task's child was prompted again and is left alone:", { taskId: task.id, sessionID: sessionId })
      }
      over = run === "another" ||
        (run === "cancelled" && await this.abortSessionWithLogging(sessionId, `task cancellation (try ${child.tries})`))
    } finally {
      child.running = undefined
    }
    if (over) {
      this.releaseStoppingChild(child)
    } else if (child.tries >= MAX_CANCEL_ABORTS) {
      log("[background-agent] Gave up aborting a cancelled task's child, which may still run; its slot is free again:", {
        taskId: task.id, sessionID: sessionId, tries: child.tries,
      })
      this.releaseStoppingChild(child, { stopped: false })
    } else if (!this.shutdownTriggered) {
      this.startPolling()
    }
  }

  private async runOfStoppingChild({ task, sessionId, cancelledAt }: StoppingChild): Promise<"cancelled" | "another" | "unknown"> {
    const messages = await withTimeout(this.readChildMessages(sessionId, CHILD_HISTORY_WINDOW), CANCEL_READ_TIMEOUT_MS)
      .catch((error: unknown) => {
        log("[background-agent] A cancelled task's child could not be looked at in time:", { taskId: task.id, sessionID: sessionId, error })
        return "unreadable" as const
      })
    if (messages === "unreadable") return "unknown"
    const promptedAgain = messages.some((message) => message.info?.role === "user" &&
      (message.info.time?.created ?? 0) > cancelledAt && !isCompaction(message) &&
      // The run's own prompt, sent just before the cancel, may be stored after it.
      !message.parts?.some((part) => part.text?.startsWith(task.prompt)))
    return promptedAgain ? "another" : "cancelled"
  }

  private releaseStoppingChild(child: StoppingChild, { stopped = true }: { readonly stopped?: boolean } = {}): void {
    if (this.stoppingChildren.get(child.sessionId) !== child) return
    this.stoppingChildren.delete(child.sessionId)
    child.task.childAbort = stopped ? undefined : "given up"
    if (child.concurrencyKey) this.concurrencyManager.release(child.concurrencyKey)
  }

  /** One more try for every cancelled child that may still be busy with the run it was cancelled in. Does not wait for them. */
  private repeatCancelAborts(statuses: SessionStatusMap | undefined): void {
    for (const child of this.stoppingChildren.values()) {
      if (child.running) continue
      const status = statuses?.[child.sessionId]
      // Without any statuses the child may be busy, so that try is made, and counted, as well.
      const stopped = statuses !== undefined && (!status || !isActiveSessionStatus(status.type))
      if (stopped || !this.taskRecovery.owns(child.sessionId)) {
        this.releaseStoppingChild(child)
        continue
      }
      child.running = this.abortStoppingChild(child)
    }
  }

  /**
   * Cancels a pending task by removing it from queue and marking as cancelled.
   * Does NOT abort session (no session exists yet) or release concurrency slot (wasn't acquired).
   */
  cancelPendingTask(taskId: string): boolean {
    const task = this.tasks.get(taskId)
    if (!task || task.status !== "pending") {
      return false
    }

    void this.cancelTask(taskId, { source: "cancelPendingTask", abortSession: false })
    return true
  }

  private startPolling(): void {
    if (this.pollingInterval) return

    this.pollingInterval = setInterval(() => {
      this.pollRunningTasks()
    }, POLLING_INTERVAL_MS)
    this.pollingInterval.unref()
  }

  private stopPolling(): void {
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval)
      this.pollingInterval = undefined
    }
  }

  private registerProcessCleanup(): void {
    registerManagerForCleanup(this)
  }

  private unregisterProcessCleanup(): void {
    unregisterManagerForCleanup(this)
  }

  /**
   * Get all running tasks (for compaction hook)
   */
  getRunningTasks(): BackgroundTask[] {
    return Array.from(this.tasks.values()).filter((t) => t.status === "running")
  }

  /** Tasks still running or waiting for a slot: what a restart of this process would cut off. */
  listUnfinishedTasks(): BackgroundTask[] {
    return Array.from(this.tasks.values()).filter((t) => t.status === "running" || t.status === "pending")
  }

  countOwnerWork(): { queuedTasks: number; runningTasks: number; pendingParentWakes: number } {
    let queuedTasks = 0
    let runningTasks = 0
    const activeSessions = new Set<string>()
    for (const task of this.tasks.values()) {
      if (task.status === "pending") queuedTasks++
      else if (task.status === "running") runningTasks++
      else continue
      if (task.sessionId) activeSessions.add(task.sessionId)
    }
    // A cancelled launch can still be unwinding an in-flight session creation.
    for (const task of this.launchingTasks) {
      if (task.status === "running" || task.status === "pending") continue
      runningTasks++
      if (task.sessionId) activeSessions.add(task.sessionId)
    }
    for (const sessionID of this.syncAttachedSessions.keys()) {
      if (!activeSessions.has(sessionID)) runningTasks++
    }
    return { queuedTasks, runningTasks, pendingParentWakes: this.countPendingParentWakes() }
  }

  private countPendingParentWakes(): number {
    const parents = new Set(this.parentWakeNotifier.undeliveredWakeSessions())
    for (const wake of this.taskRunRecovery.listHolds()) parents.add(wake.sessionID)
    // Its notices stay in the ledger for its return, but they must not keep this process from ever being idle.
    for (const parent of parents) {
      if (this.parentWakeNotifier.livesElsewhere(parent) && !this.parentWakeNotifier.hasNotificationPreparation(parent)) parents.delete(parent)
    }
    for (const parent of this.notificationQueueByParent.keys()) parents.add(parent)
    for (const parent of this.pendingNotifications.keys()) parents.add(parent)
    return parents.size
  }

  /** Wakes this process still owes a parent session, which a restart of this process would lose with it. */
  listUndeliveredParentWakes(): UndeliveredParentWake[] {
    return this.parentWakeNotifier.listUndeliveredWakes(this.taskRunRecovery.listHolds())
  }

  restoreParentWakeReceipt(sessionID: string, receipt: Parameters<ParentWakeNotifier["restoreReceipt"]>[1]): void {
    this.parentWakeNotifier.restoreReceipt(sessionID, receipt)
    this.updateBackgroundTaskMarker(sessionID)
  }

  /**
   * Get all non-running tasks still in memory (for compaction hook)
   */
  getNonRunningTasks(): BackgroundTask[] {
    return Array.from(this.tasks.values()).filter((t) => t.status !== "running")
  }

  /**
   * Safely complete a task with race condition protection.
   * Returns true if task was successfully completed, false if already completed by another path.
   *
   * `openTodos` completes it on an answer that left todos open, as of when that answer ended: its result is what the child
   * had written by then, and a prompt from then on is a run of its own. The child itself is left alone, neither aborted
   * nor closed, because something may have set it going again since it was last looked at.
   */
  private async tryCompleteTask(
    task: BackgroundTask,
    source: string,
    options: { readonly promptWaiting?: boolean; readonly openTodos?: { readonly answeredAt: Date; readonly note: string } } = {},
  ): Promise<boolean> {
    if (task.sessionId && this.resumeHandoffs.has(task.sessionId)) return false
    if (this.shutdownTriggered || !this.taskRecovery.owns(task.sessionId)) return false
    // Guard: Check if task is still running (could have been completed by another path)
    if (task.status !== "running") {
      log("[background-agent] Task already completed, skipping:", { taskId: task.id, status: task.status, source })
      return false
    }

    // Reserve a notification-preparation slot for the parent BEFORE flipping the
    // child to a terminal status. The instant status becomes "completed",
    // hasActiveChildTasks() returns false, yet the parent wake is not queued until
    // after the awaited session teardown below (abort carries a 10s timeout, plus
    // the tmux callback). Without this reservation a parent sync poller would see
    // "no active children and no pending wake" during that window and settle on a
    // stale, pre-result turn. The reservation is released in `finally`, by which
    // point the wake has been queued (or notification has otherwise concluded).
    const notificationParentSessionID = task.parentSessionId
    const preparation = this.trackNotificationPreparation(notificationParentSessionID)
    try {
      // Atomically mark as completed to prevent race conditions
      if (task.currentAttemptID) {
        finalizeAttempt(task, task.currentAttemptID, "completed")
      } else {
        task.status = "completed"
        task.completedAt = new Date()
      }
      if (options.openTodos) {
        task.completedAt = options.openTodos.answeredAt
        task.openTodosNote = options.openTodos.note
        const attempt = getCurrentAttempt(task)
        if (attempt) attempt.completedAt = task.completedAt
      }
      this.taskHistory.record(task.parentSessionId, {
        id: task.id,
        sessionID: task.sessionId,
        agent: task.agent,
        description: task.description,
        status: "completed",
        category: task.category,
        startedAt: task.startedAt,
        completedAt: task.completedAt,
      })

      if (task.rootSessionId) {
        this.unregisterRootDescendant(task.rootSessionId)
      }

      removeTaskToastTracking(task.id)

      // Release concurrency BEFORE any async operations to prevent slot leaks
      if (task.concurrencyKey) {
        this.concurrencyManager.release(task.concurrencyKey)
        task.concurrencyKey = undefined
      }

      this.markForNotification(task)
      const notice = this.captureTaskNotice(task)

      const idleTimer = this.idleDeferralTimers.get(task.id)
      if (idleTimer) {
        clearTimeout(idleTimer)
        this.idleDeferralTimers.delete(task.id)
      }

      const sessionID = notice.task.sessionId
      if (sessionID && !options.openTodos) {
        subagentSessions.delete(sessionID)
        clearSessionAgent(sessionID)
        clearDelegatedChildSessionBootstrap(sessionID)
        SessionCategoryRegistry.remove(sessionID)

        // Awaited to prevent dangling promise during subagent teardown (Bun/WebKit SIGABRT)
        // An abort would also drop a run the engine has queued for a prompt that is still waiting.
        if (!options.promptWaiting && !(await this.hasWaitingDirectPrompt(task, sessionID))) {
          await this.abortSessionWithLogging(sessionID, `task completion (${source})`)
        }

        // @allow Notify tmux to close the pane immediately. client.session.abort() does not
        // reliably emit session.deleted, so the polling fallback (60-min SESSION_TIMEOUT_MS)
        // leaves panes orphaned for too long. See #4773.
        if (task.runId === notice.task.runId) {
          await this.onSubagentSessionDeleted?.({ sessionID }).catch((error) => {
            log("[background-agent] onSubagentSessionDeleted callback failed:", {
              taskId: task.id,
              sessionID,
              error: String(error),
            })
          })
        }
      }

      // Update continuation marker for CLI run mode
      if (notificationParentSessionID) {
        this.updateBackgroundTaskMarker(notificationParentSessionID)
      }

      try {
        await this.enqueueTaskNotice(task, notice)
        log(`[background-agent] Task completed via ${source}:`, task.id)
      } catch (err) {
        log("[background-agent] Error in notifyParentSession:", { taskId: task.id, error: err })
        // Concurrency already released, notification failed but task is complete
      }

      return true
    } finally {
      preparation?.[Symbol.dispose]()
      if (notificationParentSessionID) this.updateBackgroundTaskMarker(notificationParentSessionID)
    }
  }

  private captureTaskNotice(task: BackgroundTask): TaskNotice {
    const runId = (task.runId ??= crypto.randomUUID())
    const snapshot = { ...task, runId, attempts: cloneAttempts(task), progress: task.progress && { ...task.progress } }
    if (this.enableParentSessionNotifications && !this.notifiedRuns.get(task)?.has(runId)) this.taskResults.add(snapshot)
    return {
      task: snapshot,
      arrivedAt: Date.now(),
      result: task.sessionId && this.enableParentSessionNotifications && this.taskRecovery.owns(task.sessionId)
        ? readTaskNotificationResult(this.client, task.sessionId, task.cwd ?? this.directory, {
            since: taskOutputSince(task),
            until: task.completedAt?.getTime(),
            ...(task.analysis && { maxChars: Infinity }),
          })
        : undefined,
    }
  }

  private trackNotificationPreparation(sessionID: string): Disposable | undefined {
    if (!sessionID) return undefined
    this.parentWakeNotifier.reserveNotificationPreparation(sessionID)
    return { [Symbol.dispose]: () => this.parentWakeNotifier.releaseNotificationPreparation(sessionID) }
  }

  private enqueueTaskNotice(task: BackgroundTask, captured?: TaskNotice): Promise<void> {
    using preparation = this.trackNotificationPreparation(captured?.task.parentSessionId ?? task.parentSessionId)
    const notice = captured ?? this.captureTaskNotice(task)
    return this.enqueueNotificationForParent(notice.task.parentSessionId, () => this.notifyParentSession(task, notice)).catch((error: unknown) => {
      this.taskResults.drop(notice.task.runId)
      throw error
    })
  }

  private async notifyParentSession(liveTask: BackgroundTask, notice = this.captureTaskNotice(liveTask)): Promise<void> {
    const { task } = notice
    if (this.shutdownTriggered || !this.taskRecovery.owns(task.sessionId)) return this.taskResults.drop(task.runId)
    const runs = this.notifiedRuns.get(liveTask) ?? new Set<string>()
    if (runs.has(task.runId)) {
      log("[background-agent] Skipped a second notice for a task run that already reported:", {
        taskId: task.id,
        status: task.status,
      })
      return
    }
    runs.add(task.runId)
    this.notifiedRuns.set(liveTask, runs)
    const duration = formatDuration(task.startedAt ?? new Date(), task.completedAt)

    log("[background-agent] notifyParentSession called for task:", task.id)

    // Show toast notification
    const toastManager = getTaskToastManager()
    if (toastManager) {
      toastManager.showCompletionToast({
        id: task.id,
        description: task.description,
        duration,
      })
    }

    if (liveTask.runId === task.runId) this.cleanupPendingByParent(task)

    const result = await notice.result
    const fork = task.ownMessagesSince !== undefined
    if ((fork || task.analysis) && task.status === "completed" && this.enableParentSessionNotifications && !result?.text.trim()) {
      task.status = "error"
      task.error = fork
        ? "The fork ended without an answer of its own: nothing it wrote after the fork point could be read."
        : "no report: the model ended its turn without one that could be read"
      if (liveTask.runId === task.runId && liveTask.status === "completed") {
        liveTask.status = task.status
        liveTask.error = task.error
      }
    }
    // A fork that ended without its own answer failed, unless it was cancelled.
    const statusText =
      task.status === "completed"
        ? "COMPLETED"
        : task.status === "cancelled"
          ? "CANCELLED"
          : fork || task.status === "error"
            ? "ERROR"
            : task.status === "interrupt"
              ? "INTERRUPTED"
              : "CANCELLED"
    const siblings = await this.readSiblings(task)
    const terminal: BackgroundTaskNotificationInput = {
      task: {
        id: task.id,
        runId: task.runId,
        sessionId: task.sessionId,
        description: task.description,
        status: task.status,
        error: task.error,
        openTodosNote: task.openTodosNote,
        stoppedByPerson: task.stoppedByPerson,
        analysis: task.analysis,
        attempts: task.attempts?.filter((attempt) => !attempt.runId || attempt.runId === task.runId),
      },
      duration,
      statusText,
      ...siblings.open,
      result,
      usage: { toolCalls: task.progress?.toolCalls },
      answeredPrompts: task.answeredPrompts?.size,
      grouped: this.taskGroups.isGrouped(task),
    }
    if (this.enableParentSessionNotifications) {
      this.taskRunRecovery.terminal(task, {
        notification: buildBackgroundTaskNotificationText({ ...terminal, grouped: false }),
        shouldReply: this.shouldReplyToParentNotice(task, { noneActive: siblings.active.every(isQueuedByPerson), isFailure: statusText !== "COMPLETED" }),
      })
    }
    const grouped = this.taskGroups.collect(task, terminal)
    // The removal timer is independent of the notice and outlasts its delivery by minutes.
    if (liveTask.runId === task.runId && TERMINAL_BACKGROUND_TASK_STATUSES.has(liveTask.status)) {
      this.scheduleTaskRemoval(task.id)
    }
    if (grouped.kind === "hold") {
      log("[background-agent] Holding a fan-out member's notice until its group finishes:", {
        taskId: task.id,
        groupId: task.groupId,
      })
      return
    }
    await this.queueParentNotice(task, grouped.notification, siblings.active, notice.arrivedAt)
  }

  /** Registers a fan-out group before its children launch, so each child's notice is held for the group. */
  registerTaskGroup(groupId: string, input: { size: number; parentSessionId: string }): void {
    this.taskGroups.register(groupId, input)
  }

  /** Sets a fan-out group's size to the children that actually launched, delivering it if they all finished already. */
  settleTaskGroupSize(groupId: string, size: number): void {
    const ready = this.taskGroups.settleSize(groupId, size)
    if (!ready) return
    this.enqueueNotificationForParent(ready.task.parentSessionId, async () => {
      const siblings = await this.readSiblings(ready.task)
      await this.queueParentNotice(ready.task, ready.notificationWith(siblings.open), siblings.active)
    }).catch((error) => log("[background-agent] Error delivering a settled fan-out group:", { groupId, error }))
  }

  /**
   * The parent's other tasks. One whose session was busy when its status was read keeps this notice from waking the
   * parent, unless a person queued its result; what the notice says goes by those still unsettled after the read.
   */
  private async readSiblings(task: Pick<BackgroundTask, "id" | "parentSessionId">): Promise<{ readonly active: readonly BackgroundTask[]; readonly open: OpenSiblings }> {
    if (!this.enableParentSessionNotifications) return { active: [], open: { allComplete: true, remainingCount: 0 } }
    const siblings = await Promise.all(this.getTasksByParentSession(task.parentSessionId)
      .filter(({ id, status }) => id !== task.id && (status === "running" || status === "pending"))
      .map(async (sibling) => ({ sibling, active: sibling.status === "running" && sibling.sessionId !== undefined
        ? await this.isSessionActive(sibling.sessionId, sibling.cwd) : undefined })))
    const open = siblings.filter(({ sibling }) => sibling.status === "running" || sibling.status === "pending")
    const unconfirmed = open.flatMap(({ sibling: { id, description }, active }) => active === false ? [{ id, description }] : [])
    return {
      active: siblings.flatMap(({ sibling, active }) => active === true ? [sibling] : []),
      open: { allComplete: open.length === 0, remainingCount: open.length - unconfirmed.length, unconfirmed },
    }
  }

  private shouldReplyToParentNotice(
    { runId, resultWake, wake }: BackgroundTask,
    { noneActive, isFailure }: { readonly noneActive: boolean; readonly isFailure: boolean },
  ): boolean {
    const chosen = (runId === undefined ? undefined : this.taskResults.get(runId)?.wake) ?? resultWake
    if (chosen !== undefined) return chosen === "turn"
    return isFailure || wake === "each" || (wake === undefined && noneActive)
  }

  private async queueParentNotice(task: BackgroundTask, notification: string, activeSiblings: readonly BackgroundTask[], arrivedAt?: number): Promise<void> {
    if (this.enableParentSessionNotifications) {
      const parentPromptContext = await this.resolveParentWakePromptContext(task)

      log("[background-agent] notifyParentSession context:", {
        taskId: task.id,
        resolvedAgent: parentPromptContext.agent,
        resolvedModel: parentPromptContext.model,
      })

      const isFailureWake = isFailureParentWake({ notifications: [notification], shouldReply: true })

      const shouldDeferNotification = await this.isSessionActive(task.parentSessionId)
      // From here to the queueing nothing yields: a person's switch counts up to now, and is too late from then on.
      const noneActive = activeSiblings.every(isQueuedByPerson)
      const shouldReply = this.shouldReplyToParentNotice(task, { noneActive, isFailure: isFailureWake })
      const result = task.runId === undefined ? undefined : this.taskResults.get(task.runId)
      if (result) this.taskResults.queued(result, notification, shouldReply ? "turn" : "queue")

      if (shouldDeferNotification) {
        this.queuePendingParentWake(
          task.parentSessionId,
          notification,
          parentPromptContext,
          shouldReply,
          PENDING_PARENT_WAKE_DEBOUNCE_MS,
          undefined,
          arrivedAt,
        )
        log("[background-agent] Queued notification while parent session is active:", {
          taskId: task.id,
          noneActive,
          isFailureWake,
          shouldReply,
        })
      } else {
        this.queuePendingParentWake(
          task.parentSessionId,
          notification,
          parentPromptContext,
          shouldReply,
          PENDING_PARENT_WAKE_DEBOUNCE_MS,
          undefined,
          arrivedAt,
        )
        log("[background-agent] Queued notification for short-debounce flush to idle parent:", {
          taskId: task.id,
          noneActive,
          isFailureWake,
          shouldReply,
        })
      }
    } else {
      log("[background-agent] Parent session notifications disabled, skipping prompt injection:", {
        taskId: task.id,
        parentSessionID: task.parentSessionId,
      })
    }
  }

  private async resolveParentWakePromptContext(
    task: Pick<BackgroundTask, "id" | "parentSessionId" | "parentAgent" | "parentTools">,
    signal?: AbortSignal,
  ): Promise<ParentWakePromptContext> {
    let agent: string | undefined = task.parentAgent
    let model: { providerID: string; modelID: string } | undefined
    let tools: Record<string, boolean> | undefined = task.parentTools
    let variant: string | undefined

    try {
      const abort = new AbortController()
      const deadline = setTimeout(() => abort.abort(), 5_000)
      const messagesResp = await this.client.session.messages({
        path: { id: task.parentSessionId }, query: { directory: this.directory, limit: 32 }, signal: signal ?? abort.signal,
      }).finally(() => clearTimeout(deadline))
      const messages = normalizeSDKResponse(
        messagesResp,
        [] as Array<{
          info?: {
            agent?: string
            model?: { providerID: string; modelID: string; variant?: string }
            modelID?: string
            providerID?: string
            tools?: Record<string, boolean | "allow" | "deny" | "ask">
          }
        }>,
      )
      const promptContext = resolvePromptContextFromSessionMessages(messages, task.parentSessionId)
      const normalizedTools = isRecord(promptContext?.tools) ? normalizePromptTools(promptContext.tools) : undefined

      if (promptContext?.agent || promptContext?.model || normalizedTools) {
        agent = promptContext?.agent ?? task.parentAgent
        model =
          promptContext?.model?.providerID && promptContext.model.modelID
            ? { providerID: promptContext.model.providerID, modelID: promptContext.model.modelID }
            : undefined
        variant = promptContext?.model?.variant
        tools = normalizedTools ?? tools
      }
    } catch (error) {
      if (isAbortedSessionError(error)) {
        log("[background-agent] Parent session aborted while loading messages; using messageDir fallback:", {
          taskId: task.id,
          parentSessionID: task.parentSessionId,
        })
      }
      const messageDir = join(MESSAGE_STORAGE, task.parentSessionId)
      const currentMessage = messageDir ? findNearestMessageExcludingCompaction(messageDir, task.parentSessionId) : null
      agent = currentMessage?.agent ?? task.parentAgent
      model =
        currentMessage?.model?.providerID && currentMessage?.model?.modelID
          ? { providerID: currentMessage.model.providerID, modelID: currentMessage.model.modelID }
          : undefined
      variant = currentMessage?.model?.variant
      tools = normalizePromptTools(currentMessage?.tools) ?? tools
    }

    const resolvedTools = resolveInheritedPromptTools(task.parentSessionId, tools)
    return {
      ...(agent !== undefined ? { agent } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(variant !== undefined ? { variant } : {}),
      ...(resolvedTools ? { tools: resolvedTools } : {}),
    }
  }

  private async isSessionActive(sessionID: string, directory = this.directory): Promise<boolean> {
    const resolved = await resolveDispatchClient(this.client, sessionID)
    const client = resolved.client as OpencodeClient
    return isOpenCodeSessionActive({ session: { status: () => client.session.status({ query: { directory } }) } }, sessionID)
  }

  private recordScheduledFlushSettled(sessionID: string): void {
    this.updateBackgroundTaskMarker(sessionID)
    this.scheduledFlushSettledCounts.set(sessionID, (this.scheduledFlushSettledCounts.get(sessionID) ?? 0) + 1)
    const waiters = this.scheduledFlushSettledWaiters.get(sessionID)
    if (waiters && waiters.length > 0) {
      this.scheduledFlushSettledWaiters.set(sessionID, [])
      for (const waiter of waiters) {
        waiter()
      }
    }
  }

  /**
   * Test-only: monotonic count of scheduled parent-wake flushes that have settled
   * for this session (the real onScheduledFlushSettled signal). Capture this
   * BEFORE triggering a flush, then awaitScheduledFlush(sessionID, captured) so a
   * settle that races between trigger and await is not missed.
   */
  getScheduledFlushSettledCount(sessionID: string): number {
    return this.scheduledFlushSettledCounts.get(sessionID) ?? 0
  }

  /**
   * Test-only: resolves once the settled-flush count for this session exceeds
   * `sinceCount` (captured before the flush was triggered). Deterministic — no
   * blind sleep past the debounce, and no registration-after-settle race.
   */
  awaitScheduledFlush(sessionID: string, sinceCount: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const arm = (): void => {
        if ((this.scheduledFlushSettledCounts.get(sessionID) ?? 0) > sinceCount) {
          resolve()
          return
        }
        const waiters = this.scheduledFlushSettledWaiters.get(sessionID) ?? []
        waiters.push(arm)
        this.scheduledFlushSettledWaiters.set(sessionID, waiters)
      }
      arm()
    })
  }

  private queuePendingParentWake(
    sessionID: string,
    notification: string,
    promptContext: ParentWakePromptContext,
    shouldReply: boolean,
    delayMs?: number,
    recoverDisplaced?: true,
    arrivedAt?: number,
    sentAgain?: true,
  ): void {
    if (this.shutdownTriggered) return
    this.parentWakeNotifier.queuePendingParentWake(sessionID, notification, promptContext, shouldReply, delayMs, recoverDisplaced, arrivedAt, sentAgain)
    this.updateBackgroundTaskMarker(sessionID)
  }

  private async flushPendingParentWake(sessionID: string): Promise<void> {
    try {
      await this.parentWakeNotifier.flushPendingParentWake(sessionID)
    } finally {
      this.updateBackgroundTaskMarker(sessionID)
    }
  }

  private hasRunningTasks(): boolean {
    for (const task of this.tasks.values()) {
      if (task.status === "running") return true
    }
    return false
  }

  private pruneStaleTasksAndNotifications(allStatuses?: SessionStatusMap): void {
    pruneStaleTasksAndNotifications({
      owns: (sessionID) => this.taskRecovery.owns(sessionID),
      tasks: this.tasks,
      notifications: this.notifications,
      taskTtlMs: this.config?.taskTtlMs,
      taskCleanupDelayMs: this.config?.taskCleanupDelayMs,
      sessionStatuses: allStatuses,
      hasPendingRemovalTimer: (taskId) => this.completionTimers.has(taskId),
      hasAttachedSyncSession: (sessionID) => this.syncAttachedSessions.has(sessionID),
      isHandoffReserved: (sessionID) => this.resumeHandoffs.has(sessionID),
      onTaskPruned: (taskId, task, errorMessage) => {
        const wasPending = task.status === "pending"
        log("[background-agent] Pruning stale task:", {
          taskId,
          status: task.status,
          age:
            Math.round(
              ((wasPending ? task.queuedAt?.getTime() : task.startedAt?.getTime())
                ? Date.now() - (wasPending ? task.queuedAt!.getTime() : task.startedAt!.getTime())
                : 0) / 1000,
            ) + "s",
        })
        task.status = "error"
        task.error = errorMessage
        task.completedAt = new Date()
        if (!wasPending && task.rootSessionId) {
          this.unregisterRootDescendant(task.rootSessionId)
        }
        this.taskHistory.record(task.parentSessionId, {
          id: task.id,
          sessionID: task.sessionId,
          agent: task.agent,
          description: task.description,
          status: "error",
          category: task.category,
          startedAt: task.startedAt,
          completedAt: task.completedAt,
        })
        if (task.concurrencyKey) {
          this.concurrencyManager.release(task.concurrencyKey)
          task.concurrencyKey = undefined
        }
        removeTaskToastTracking(task.id)
        const existingTimer = this.completionTimers.get(taskId)
        if (existingTimer) {
          clearTimeout(existingTimer)
          this.completionTimers.delete(taskId)
        }
        const idleTimer = this.idleDeferralTimers.get(taskId)
        if (idleTimer) {
          clearTimeout(idleTimer)
          this.idleDeferralTimers.delete(taskId)
        }
        if (wasPending) {
          const key = this.concurrencyManager.getConcurrencyKey(this.getRawConcurrencyKeyFromTask(task))
          const queue = this.queuesByKey.get(key)
          if (queue) {
            const index = queue.findIndex((item) => item.task.id === taskId)
            if (index !== -1) {
              queue.splice(index, 1)
              if (queue.length === 0) {
                this.queuesByKey.delete(key)
              }
            }
          }
        }
        this.cleanupPendingByParent(task)
        // Update continuation marker for CLI run mode
        if (task.parentSessionId) {
          this.updateBackgroundTaskMarker(task.parentSessionId)
        }
        this.markForNotification(task)
        this.enqueueTaskNotice(task).catch((err) => {
          log("[background-agent] Error in notifyParentSession for stale-pruned task:", { taskId: task.id, error: err })
        })
      },
    })
  }

  private async checkAndInterruptStaleTasks(allStatuses: SessionStatusMap | undefined): Promise<void> {
    await checkAndInterruptStaleTasks({
      tasks: Array.from(this.tasks.values()).filter((task) =>
        (!task.sessionId || !this.resumeHandoffs.has(task.sessionId)) && this.taskRecovery.owns(task.sessionId)),
      client: this.client,
      directory: this.directory,
      config: this.config,
      concurrencyManager: this.concurrencyManager,
      notifyParentSession: (task) => this.enqueueTaskNotice(task),
      sessionStatuses: allStatuses,
      abortSession: (sessionId) => this.abortSessionWithLogging(sessionId, "stale task poll"),
      isHandoffReserved: (sessionID) => this.resumeHandoffs.has(sessionID),
    })
  }

  private async verifySessionExists(sessionID: string): Promise<boolean> {
    return verifySessionStillExists(this.client, sessionID, this.directory)
  }

  private async failCrashedTask(task: BackgroundTask, errorMessage: string): Promise<void> {
    if (task.currentAttemptID) {
      finalizeAttempt(task, task.currentAttemptID, "error", errorMessage)
    } else {
      task.status = "error"
      task.error = errorMessage
      task.completedAt = new Date()
    }
    if (task.rootSessionId) {
      this.unregisterRootDescendant(task.rootSessionId)
    }
    this.taskHistory.record(task.parentSessionId, {
      id: task.id,
      sessionID: task.sessionId,
      agent: task.agent,
      description: task.description,
      status: "error",
      category: task.category,
      startedAt: task.startedAt,
      completedAt: task.completedAt,
    })
    if (task.concurrencyKey) {
      this.concurrencyManager.release(task.concurrencyKey)
      task.concurrencyKey = undefined
    }

    const completionTimer = this.completionTimers.get(task.id)
    if (completionTimer) {
      clearTimeout(completionTimer)
      this.completionTimers.delete(task.id)
    }
    const idleTimer = this.idleDeferralTimers.get(task.id)
    if (idleTimer) {
      clearTimeout(idleTimer)
      this.idleDeferralTimers.delete(task.id)
    }

    this.cleanupPendingByParent(task)
    this.clearNotificationsForTask(task.id)
    removeTaskToastTracking(task.id)
    this.scheduleTaskRemoval(task.id)
    if (task.sessionId) {
      clearDelegatedChildSessionBootstrap(task.sessionId)
      SessionCategoryRegistry.remove(task.sessionId)
    }

    // Update continuation marker for CLI run mode
    if (task.parentSessionId) {
      this.updateBackgroundTaskMarker(task.parentSessionId)
    }

    this.markForNotification(task)
    this.enqueueTaskNotice(task).catch((err) => {
      log("[background-agent] Error in notifyParentSession for crashed task:", { taskId: task.id, error: err })
    })
  }

  /** Every session's status, or undefined when it cannot be read: an empty map would show every child idle and unpaused. */
  private async readSessionStatuses(signal?: AbortSignal): Promise<SessionStatusMap | undefined> {
    let error: unknown = "session.status unavailable"
    if (typeof this.client?.session?.status === "function") {
      try {
        const result = await (signal ? this.client.session.status({ signal }) : this.client.session.status())
        if (!isRecord(result) || !result.error) return normalizeSDKResponse(result, {})
        error = result.error
      } catch (thrown) {
        error = thrown
      }
    }
    if (!this.loggedSessionStatusUnavailable) {
      log("[background-agent] Unable to read session statuses:", { error })
      this.loggedSessionStatusUnavailable = true
    }
    return undefined
  }

  private async pollRunningTasks(): Promise<void> {
    if (this.pollingInFlight) return
    this.pollingInFlight = true
    try {
      const allStatuses = await this.readSessionStatuses()
      this.repeatCancelAborts(allStatuses)
      this.pruneStaleTasksAndNotifications(allStatuses)

      await this.checkAndInterruptStaleTasks(allStatuses)

      const observations: SilentChildObservation[] = []
      for (const task of this.tasks.values()) {
        if (this.shutdownTriggered || !this.taskRecovery.owns(task.sessionId)) continue
        if (task.status !== "running") continue

        const sessionID = task.sessionId
        if (!sessionID) continue
        const runId = task.runId
        const attemptID = task.currentAttemptID
        const isCurrent = () => !this.resumeHandoffs.has(sessionID) && task.status === "running" && task.sessionId === sessionID &&
          task.runId === runId && task.currentAttemptID === attemptID && this.taskRecovery.owns(sessionID)
        if (!isCurrent()) continue
        let observed: Pick<SilentChildObservation, "status" | "mayGoOn"> | undefined
        // Any poll that does not count towards this wait ends it.
        const { openTodosWait } = task
        task.openTodosWait = undefined

        try {
          // Without statuses nothing below can be decided: a pause, a resume or an idle child all look alike.
          if (allStatuses === undefined) continue
          const sessionStatus = allStatuses[sessionID]
          const pause = readChildPause(sessionStatus, task.parentSessionId)
          if (pause && (pause.state === "paused" || !(sessionStatus && isActiveSessionStatus(sessionStatus.type)))) {
            resetTurnWaits(task)
            if (isFinalPause(pause)) {
              // A recovery pause with no resubmission evidence is final: nothing lifts it, because its input may already have
              // run or can no longer be sent as it was. The run ends here, as its only notice.
              const fallback = pause.action === "relaunch" ? UNSENDABLE_ERROR : OUTCOME_UNKNOWN_ERROR
              await this.failCrashedTask(task, pause.reason ?? fallback)
              continue
            }
            // Over in a moment, and nothing for the parent to act on. One left behind is announced like any other.
            if (isPassingPause(pause)) {
              task.passedPause = pause.at
              continue
            }
            if (pause.failedStep) {
              // Another try failed, unless a step ended whole since: then this is a failure of its own. The next poll asks
              // again when the history cannot be read.
              const read = task.pausedAt === pause.at ? undefined : await this.endFailedStepWait(task, sessionID)
              if (read === "unreadable" || !isCurrent()) continue
              task.pausedAt = pause.at
              task.unpausedFrom = undefined
              task.passedPause = undefined
              task.pauseReason = pause.reason ?? `paused by ${pause.by}`
              const wait = (task.failedStepWait ??= { since: pause.at, told: false })
              if (!wait.told && Date.now() - wait.since >= FAILED_STEP_QUIET_MS) {
                wait.told = true
                await this.queueChildStateNotice(task, childPausedNotice(task, { ...pause, at: wait.since }), task.wake !== "none", wait.since + FAILED_STEP_QUIET_MS)
              }
              continue
            }
            const announced = task.pausedAt === pause.at
            if (!announced || this.pausedTurnUnread.has(task)) {
              const park = !announced && pause.action === "park" ? await readStoredPark(this.client, task, pause) : undefined
              // The park is over, or a pause such as a person's has replaced it; the next poll tells what is true then.
              if (park === "replaced") continue
              this.pausedTurnUnread.delete(task)
              const turn = await this.readPausedTurn(task, sessionID)
              if (turn === "unreadable" || !isCurrent()) this.pausedTurnUnread.add(task)
              // Recorded only once it is announced: a resume handoff released mid-read leaves it for the next poll.
              if (!isCurrent()) continue
              const answered = turn !== "unreadable" && turn?.kind === "answered" ? turn : undefined
              // Nothing goes on from a turn a person ended, also once the pause ends. A prompt after it still waits, and
              // then the turn is not the last word.
              if (answered?.ended) {
                await this.tryCompleteTask(task, "polling (paused, its turn ended by a person)")
                continue
              }
              if (announced) continue
              task.failedStepWait = undefined
              task.pausedAt = pause.at
              task.unpausedFrom = undefined
              task.passedPause = undefined
              task.pauseReason = pause.reason ?? `paused by ${pause.by}`
              await this.queueChildStateNotice(task, childPausedNotice(task, pause, { resubmittable: park === "resubmittable", answerReady: answered !== undefined }), task.wake !== "none", pause.at)
            }
            continue
          }
          if (task.pausedAt !== undefined && !pause) {
            task.unpausedFrom = task.pausedAt
            task.pausedAt = undefined
            task.pauseReason = undefined
            task.progress = { ...(task.progress ?? { toolCalls: 0 }), lastUpdate: new Date() }
          }
          // A pause that is gone does not say that the child runs: it may start late, or nothing may take its turn up.
          if (task.unpausedFrom !== undefined && sessionStatus && isActiveSessionStatus(sessionStatus.type)) {
            const { unpausedFrom } = task
            task.unpausedFrom = undefined
            if (!task.failedStepWait) await this.queueChildStateNotice(task, childResumedNotice(task, unpausedFrom), false)
            if (!isCurrent()) continue
          }
          // A try that is under way may fail again: only a finished step ends the wait.
          if (!pause) await this.endFailedStepWait(task, sessionID)
          if (!isCurrent()) continue
          // Handle retry before checking running state
          if (sessionStatus?.type === "retry" && !this.openSummaries.has(sessionID)) {
            const retryMessage =
              typeof (sessionStatus as { message?: string }).message === "string"
                ? (sessionStatus as { message?: string }).message
                : undefined
            const errorInfo = { name: "SessionRetry", message: retryMessage }
            if (await this.tryFallbackRetry(task, errorInfo, "polling:session.status")) {
              continue
            }
            if (!isCurrent()) continue
          }

          // Only skip completion when session status is actively running.
          // Unknown or terminal statuses (like "interrupted") fall through to completion.
          if (sessionStatus && isActiveSessionStatus(sessionStatus.type)) {
            task.passedPause = undefined
            resetTurnWaits(task)
            observed = { status: sessionStatus }
            log("[background-agent] Session still running, relying on event-based progress:", {
              taskId: task.id,
              sessionID,
              sessionStatus: sessionStatus.type,
              toolCalls: task.progress?.toolCalls ?? 0,
            })
            continue
          }

          if (sessionStatus && isTerminalSessionStatus(sessionStatus.type)) {
            await this.interruptTaskFromAsyncPromptFailure(task, "The child session was interrupted.", "session status")
            continue
          }

          if (sessionStatus && sessionStatus.type !== "idle") {
            log("[background-agent] Unknown session status, treating as potentially idle:", {
              taskId: task.id,
              sessionID,
              sessionStatus: sessionStatus.type,
            })
          }

          // Session is idle or no longer in status response (completed/disappeared)
          const sessionGoneFromStatus = allStatuses !== undefined && !sessionStatus
          const sessionGoneThresholdReached =
            sessionGoneFromStatus && (task.consecutiveMissedPolls ?? 0) >= MIN_SESSION_GONE_POLLS
          const completionSource =
            sessionStatus?.type === "idle" ? "polling (idle status)" : "polling (session gone from status)"
          // One read of the newest messages serves every decision below.
          const history = await this.readChildHistory(sessionID)
          if (!isCurrent()) continue
          // Nothing is decided on a history that cannot be read: not output, not a crash, not an error. The next poll reads it again.
          if (history === "unreadable") {
            this.unsettledTurnSessions.add(sessionID)
            continue
          }
          observed = { status: { type: "idle" }, mayGoOn: true }
          const hasValidOutput = await this.validateSessionHasOutput(sessionID, taskOutputSince(task), history)
          if (!isCurrent()) continue
          if (!hasValidOutput) {
            if (sessionGoneThresholdReached) {
              const sessionExists = await this.verifySessionExists(sessionID)
              if (!isCurrent()) continue
              if (!sessionExists) {
                log("[background-agent] Session no longer exists (crashed), marking task as error:", task.id)
                await this.failCrashedTask(
                  task,
                  "Subagent session no longer exists (process likely crashed). The session disappeared without producing any output.",
                )
                continue
              }

              task.consecutiveMissedPolls = 0
            }
            // Only this run's turns count: an error the child had stopped on before it was resumed is not this run's.
            const lastTurn = readLastTurn(history.messages, { since: taskOutputSince(task), apart: this.directPrompts.get(task) })
            const settled = settleLastTurn(task, lastTurn)
            if (settled !== "wait" && settled?.kind === "errored") {
              log(
                "[background-agent] Session stopped on an error with no output and was not resumed, marking task as error:",
                {
                  taskId: task.id,
                  sessionID,
                  error: settled.error.slice(0, 200),
                },
              )
              this.rememberWaitingPrompts(task, lastTurn)
              await this.failCrashedTask(task, `Subagent session stopped on an error without producing output: ${settled.error}`)
              continue
            }
            if (settled !== "wait" && settled?.kind === "answered" && settled.ended) {
              // A person cut the child off before it wrote anything: no output will come.
              this.rememberWaitingPrompts(task, lastTurn)
              await this.tryCompleteTask(task, completionSource, { promptWaiting: lastTurn?.kind === "waiting" })
              continue
            }
            log("[background-agent] Polling idle/gone but no valid output yet, waiting:", task.id)
            // Without a result, and nothing is left that would prompt it again. Only a todo list that was read says so.
            if (settled !== "wait" && !(await this.checkSessionTodos(sessionID)) &&
              this.observedIncompleteTodosBySession.get(sessionID) === false && !this.hasActiveGoal(sessionID)) observed = { status: { type: "idle" } }
            continue
          }

          // Output written before an error is not a result: only an answered last turn completes, once its waits
          // (settleLastTurn) are over.
          const lastTurn = readLastTurn(history.messages, { ignoreAborts: true, apart: this.directPrompts.get(task) })
          const turn = settleLastTurn(task, lastTurn)
          if (turn === "wait") continue
          // Nothing went on from the step the pause cut the turn off at. With a prompt behind it, the run settles as any other.
          const cutOff = lastTurn?.kind === "unfinished" ? history.messages.find(({ info }) => info?.id === lastTurn.id) : undefined
          const liftedPause = task.unpausedFrom ?? task.passedPause
          if (liftedPause !== undefined && cutOff) {
            await this.interruptNotResumed(task, sessionID, liftedPause, history, cutOff, isCurrent)
            continue
          }
          if (turn?.kind === "errored") {
            log("[background-agent] Session stopped on an error after some output and was not resumed, marking task as error:", {
              taskId: task.id,
              sessionID,
              error: turn.error.slice(0, 200),
            })
            this.rememberWaitingPrompts(task, lastTurn)
            await this.failCrashedTask(task, `Subagent session stopped on an error: ${turn.error}`)
            continue
          }

          // Nothing takes up the todos of a turn a person ended: the todo reminder leaves it alone too.
          const openTodos = turn?.ended ? [] : await this.readOpenTodos(sessionID)
          if (!isCurrent()) continue
          if (openTodos === "unreadable" || openTodos.length > 0) {
            log("[background-agent] Task has incomplete todos via polling, waiting:", task.id)
            // A team member is prompted by its team.
            const answer = task.teamRunId === undefined ? lastAnswer(history.messages, { apart: this.directPrompts.get(task) }) : undefined
            if (!answer || this.willBePrompted(sessionID)) continue
            const polls = openTodosWait?.answerID === answer.id ? openTodosWait.polls + 1 : 1
            // Another instance's jobs are on disk, so they are looked up only once the wait would end; they start it over.
            if (polls >= OPEN_TODOS_IDLE_POLLS && mayHaveRecordedJobs(sessionID)) continue
            task.openTodosWait = { answerID: answer.id, polls }
            if (polls < OPEN_TODOS_IDLE_POLLS || !(await this.stillStandsAt(task, sessionID, answer.id))) continue
            if (!isCurrent() || this.willBePrompted(sessionID)) continue
            await this.tryCompleteTask(task, "an answer whose open todos nothing took up", {
              openTodos: { answeredAt: answer.endedAt, note: openTodosNote(openTodos) },
            })
            continue
          }

          this.rememberWaitingPrompts(task, lastTurn)
          await this.tryCompleteTask(task, completionSource, { promptWaiting: lastTurn?.kind === "waiting" })
        } catch (error) {
          log("[background-agent] Poll error for task:", { taskId: task.id, error })
        } finally {
          if (observed && task.teamRunId === undefined) {
            observations.push({ task, sessionID, ...observed, isCurrent: () => this.tasks.get(task.id) === task && isCurrent() })
          }
        }
      }
      // Last, so that nothing here can hold up a completion or an error.
      for (const observation of observations) this.silentChildren.observe(observation)

      if (!this.hasRunningTasks() && this.stoppingChildren.size === 0) {
        this.stopPolling()
      }
    } finally {
      this.pollingInFlight = false
    }
  }

  /**
   * Shutdown the manager gracefully.
   * Cancels all pending concurrency waiters and clears timers.
   * Should be called when the plugin is unloaded.
   */
  shutdown({ abortRunningSessions = true }: { readonly abortRunningSessions?: boolean } = {}): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise
    this.shutdownTriggered = true
    const completion = Promise.withResolvers<void>()
    this.shutdownPromise = completion.promise
    void this.shutdownOwnedWork(abortRunningSessions).then(completion.resolve, completion.reject)
    return completion.promise
  }

  private async shutdownOwnedWork(abortRunningSessions: boolean): Promise<void> {
    clearTimeout(this.runAdoptionTimer)
    this.taskRunRecovery.close()
    this.silentChildren.close()
    this.parentWakeNotifier.stopDelivery()
    this.sessionRuntimeRetirementHandler = undefined
    log("[background-agent] Shutting down BackgroundManager")
    this.stopPolling()
    const trackedSessionIDs = new Set<string>()
    const abortRequests: Array<{ sessionID: string; promise: Promise<unknown> }> = []
    const queuedResumeParents = new Set<string>()

    // Abort all running sessions to prevent zombie processes (#1240)
    for (const task of this.tasks.values()) {
      if (task.pendingResume) {
        queuedResumeParents.add(task.parentSessionId)
        task.pendingResume = undefined
        task.status = "cancelled"
        task.completedAt = new Date()
        this.concurrencyManager.cancelWaiter(task.concurrencyGroup ?? task.agent, task.id)
        this.cleanupPendingByParent(task)
        removeTaskToastTracking(task.id)
        // Shutdown clears task history and rewrites these markers below; recording either here would be wiped by the same call.
      }
      if (task.sessionId) {
        trackedSessionIDs.add(task.sessionId)
      }

      if (abortRunningSessions && task.status === "running" && task.sessionId && this.taskRecovery.owns(task.sessionId)) {
        abortRequests.push({
          sessionID: task.sessionId,
          promise: abortWithTimeout(this.client, task.sessionId),
        })
      }
    }

    for (const child of this.stoppingChildren.values()) {
      if (abortRunningSessions && this.taskRecovery.owns(child.sessionId)) {
        abortRequests.push({ sessionID: child.sessionId, promise: child.running ?? abortWithTimeout(this.client, child.sessionId) })
      }
    }
    this.stoppingChildren.clear()

    if (abortRequests.length > 0) {
      const abortResults = await Promise.allSettled(abortRequests.map((request) => request.promise))
      for (const [index, abortResult] of abortResults.entries()) {
        if (abortResult.status === "fulfilled") continue

        log("[background-agent] Error aborting session during shutdown:", {
          error: abortResult.reason,
          sessionID: abortRequests[index]?.sessionID,
        })
      }
    }

    // Notify shutdown listeners (e.g., tmux cleanup)
    if (this.onShutdown) {
      try {
        await this.onShutdown()
      } catch (error) {
        log("[background-agent] Error in onShutdown callback:", error)
      }
    }

    // Release concurrency for all running tasks
    for (const task of this.tasks.values()) {
      if (TERMINAL_BACKGROUND_TASK_STATUSES.has(task.status)) {
        archiveBackgroundTask(task)
      } else {
        forgetBackgroundTask(task.id)
      }

      if (task.concurrencyKey) {
        this.concurrencyManager.release(task.concurrencyKey)
        task.concurrencyKey = undefined
      }
    }

    for (const timer of this.completionTimers.values()) {
      clearTimeout(timer)
    }
    this.completionTimers.clear()
    this.syncAttachedSessions.clear()

    for (const timer of this.idleDeferralTimers.values()) {
      clearTimeout(timer)
    }
    this.idleDeferralTimers.clear()

    this.parentWakeNotifier.shutdown()

    for (const sessionID of trackedSessionIDs) {
      subagentSessions.delete(sessionID)
      clearDelegatedChildSessionBootstrap(sessionID)
      SessionCategoryRegistry.remove(sessionID)
    }

    this.concurrencyManager.clear()
    this.tasks.clear()
    this.tasksByParentSession.clear()
    this.notifications.clear()
    this.pendingNotifications.clear()
    this.pendingByParent.clear()
    this.notificationQueueByParent.clear()
    this.rootDescendantCounts.clear()
    this.queuesByKey.clear()
    this.processingKeys.clear()
    this.taskHistory.clearAll()
    for (const parentSessionID of queuedResumeParents) {
      this.updateBackgroundTaskMarker(parentSessionID)
    }
    this.taskGroups.clear()
    this.unregisterProcessCleanup()
    this.taskRecovery.close()
    log("[background-agent] Shutdown complete")
  }

  private enqueueNotificationForParent(
    parentSessionID: string | undefined,
    operation: () => Promise<void>,
  ): Promise<void> {
    if (this.shutdownTriggered) return Promise.resolve()
    if (!parentSessionID) {
      return operation()
    }

    const previous = this.notificationQueueByParent.get(parentSessionID) ?? Promise.resolve()
    const cleanupQueueEntry = (): void => {
      if (this.notificationQueueByParent.get(parentSessionID) === current) {
        this.notificationQueueByParent.delete(parentSessionID)
        this.noteParentWakeGone(parentSessionID)
      }
    }

    const current = previous
      .catch((error) => {
        log("[background-agent] Continuing notification queue after previous failure:", {
          parentSessionID,
          error,
        })
      })
      .then(() => {
        if (!this.shutdownTriggered) return operation()
      })

    this.notificationQueueByParent.set(parentSessionID, current)

    void current.then(cleanupQueueEntry, cleanupQueueEntry)

    return current
  }
}
