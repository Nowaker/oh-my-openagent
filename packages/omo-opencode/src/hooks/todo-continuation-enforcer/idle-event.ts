import type { PluginInput } from "@opencode-ai/plugin"
import type { BackgroundManager } from "../../features/background-agent"
import { getSessionAgent, handedBackSyncSessions } from "../../features/claude-code-session-state"
import { normalizeSDKResponse } from "../../shared"
import { getAgentConfigKey } from "../../shared/agent-display-names"
import { log } from "../../shared/logger"
import { readRecentSessionMessages } from "../../shared/recent-session-messages"
import { latestAssistantTurnBlocksInternalPrompt } from "@oh-my-opencode/utils/prompt-async-gate/pending-tool-turn"

import { lastTurnMessage } from "../shared/last-turn-messages"
import { isLastAssistantMessageAborted } from "./abort-detection"
import { acknowledgeCompactionGuard, isCompactionGuardActive } from "./compaction-guard"
import {
  ABORT_WINDOW_MS,
  CONTINUATION_COOLDOWN_MS,
  DEFAULT_SKIP_AGENTS,
  FAILURE_RESET_WINDOW_MS,
  HOOK_NAME,
  MAX_CONSECUTIVE_FAILURES,
} from "./constants"
import { startCountdown } from "./countdown"
import { decideTodoReminder } from "./host-reminder"
import { hasUnansweredQuestion } from "./pending-question-detection"
import { findLatestMessageInfo, resolveLatestMessageInfo } from "./resolve-message-info"
import type { SessionStateStore } from "./session-state"
import { shouldStopForStagnation } from "./stagnation-detection"
import { getIncompleteCount } from "./todo"
import type { MessageWithInfo, ResolvedMessageInfo, Todo, TransferCountdownOwnerWork } from "./types"
import { captureContinuationPermit, continuationBridge } from "../../features/run-continuation-state/host-authority"

// The checks below read backwards. The open-question and pending-turn checks stop at the newest assistant message at the
// latest (the open-question check at the newest one with parts), the abort check at the last turn, which it looks for
// behind a compaction, the agent check at the newest message that names an agent or model.
export function settlesIdleDecision(messages: MessageWithInfo[]): boolean {
  return messages.some(({ info, parts }) => info?.role === "assistant" && Array.isArray(parts)) && lastTurnMessage(messages) !== undefined &&
    findLatestMessageInfo(messages).resolvedInfo !== undefined
}

export async function handleSessionIdle(args: {
  ctx: PluginInput
  sessionID: string
  sessionStateStore: SessionStateStore
  backgroundManager?: BackgroundManager
  skipAgents?: string[]
  extraInstructions?: string
  isContinuationStopped?: (sessionID: string) => boolean
  transferOwnerWork?: TransferCountdownOwnerWork
  askAgain?: () => void
}): Promise<void> {
  const {
    ctx,
    sessionID,
    sessionStateStore,
    backgroundManager,
    skipAgents = DEFAULT_SKIP_AGENTS,
    extraInstructions,
    isContinuationStopped,
    transferOwnerWork,
    askAgain,
  } = args

  log(`[${HOOK_NAME}] session.idle`, { sessionID })

  const generation = continuationBridge()?.binding(sessionID)?.generation
  const existing = sessionStateStore.getExistingState(sessionID)
  if (generation && existing?.continuationGeneration !== generation) sessionStateStore.cleanup(sessionID)
  const state = sessionStateStore.getState(sessionID)
  if (generation) state.continuationGeneration = generation
  const observedCompactionEpoch = state.recentCompactionEpoch
  state.idleBeforeWakeSettled = false

  if (state.allTodosCompletedAt) {
    log(`[${HOOK_NAME}] Skipped: all todos were already completed`, {
      sessionID,
      allTodosCompletedAt: state.allTodosCompletedAt,
    })
    return
  }

  if (state.isRecovering) {
    log(`[${HOOK_NAME}] Skipped: in recovery`, { sessionID })
    return
  }

  if (state.wasCancelled) {
    log(`[${HOOK_NAME}] Skipped: session was cancelled`, { sessionID })
    return
  }

  if (handedBackSyncSessions.has(sessionID)) {
    log(`[${HOOK_NAME}] Skipped: sync subagent already handed back to parent`, { sessionID })
    return
  }

  if (state.tokenLimitDetected) {
    log(`[${HOOK_NAME}] Skipped: token limit error detected, retry would worsen context overflow`, { sessionID })
    return
  }

  if (state.unrecoverableErrorDetected) {
    log(`[${HOOK_NAME}] Skipped: non-retryable request error detected, re-injecting would rebuild the same request`, {
      sessionID,
    })
    return
  }

  if (state.abortDetectedAt) {
    const timeSinceAbort = Date.now() - state.abortDetectedAt
    if (timeSinceAbort < ABORT_WINDOW_MS) {
      log(`[${HOOK_NAME}] Skipped: abort detected via event ${timeSinceAbort}ms ago`, { sessionID })
      state.abortDetectedAt = undefined
      return
    }
    state.abortDetectedAt = undefined
  }

  const hasRunningBgTasks = backgroundManager
    ? backgroundManager
        .getTasksByParentSession(sessionID)
        .some((task: { status: string }) => task.status === "running" || task.status === "pending")
    : false

  if (hasRunningBgTasks) {
    log(`[${HOOK_NAME}] Skipped: background tasks running`, { sessionID })
    return
  }

  // Also true at the end of the turn that read a result: its receipt is settled from the history, which this same idle
  // event has the manager read.
  if (backgroundManager?.hasPendingParentWake?.(sessionID) === true) {
    log(`[${HOOK_NAME}] Postponed: a background result is still on its way or its receipt open`, { sessionID })
    state.idleBeforeWakeSettled = true
    backgroundManager.onceParentWakeSettled?.(sessionID, () => {
      if (sessionStateStore.getExistingState(sessionID) !== state || !state.idleBeforeWakeSettled) return
      state.idleBeforeWakeSettled = false
      askAgain?.()
    })
    return
  }

  let prefetchedMessages: MessageWithInfo[] | undefined
  try {
    prefetchedMessages = await readRecentSessionMessages<MessageWithInfo>(
      ctx.client,
      { sessionID, directory: ctx.directory },
      settlesIdleDecision,
    )
    if (isLastAssistantMessageAborted(prefetchedMessages)) {
      log(`[${HOOK_NAME}] Skipped: last assistant message was aborted (API fallback)`, { sessionID })
      return
    }
    if (hasUnansweredQuestion(prefetchedMessages)) {
      log(`[${HOOK_NAME}] Skipped: pending question awaiting user response`, { sessionID })
      return
    }
    if (latestAssistantTurnBlocksInternalPrompt(prefetchedMessages)) {
      log(`[${HOOK_NAME}] Skipped: pending internal continuation response`, { sessionID })
      return
    }
  } catch (error) {
    const loggedError = error instanceof Error ? { name: error.name, message: error.message } : String(error)
    log(`[${HOOK_NAME}] Messages fetch failed, skipping continuation`, { sessionID, error: loggedError })
    return
  }

  let todos: Todo[] = []
  try {
    const response = await ctx.client.session.todo({ path: { id: sessionID } })
    todos = normalizeSDKResponse(response, [] as Todo[], { preferResponseOnMissingData: true })
  } catch (error) {
    const loggedError = error instanceof Error ? { name: error.name, message: error.message } : String(error)
    log(`[${HOOK_NAME}] Todo fetch failed`, { sessionID, error: loggedError })
    return
  }

  if (transferOwnerWork && sessionStateStore.getExistingState(sessionID) !== state) {
    log(`[${HOOK_NAME}] Skipped: the session's state was replaced during the checks`, { sessionID })
    return
  }
  if (!todos || todos.length === 0) {
    sessionStateStore.resetContinuationProgress(sessionID)
    log(`[${HOOK_NAME}] No todos`, { sessionID })
    return
  }

  const incompleteCount = getIncompleteCount(todos)
  if (incompleteCount === 0) {
    state.allTodosCompletedAt = Date.now()
    sessionStateStore.resetContinuationProgress(sessionID)
    log(`[${HOOK_NAME}] All todos complete`, { sessionID, total: todos.length })
    return
  }

  if (state.inFlight) {
    log(`[${HOOK_NAME}] Skipped: injection in flight`, { sessionID })
    return
  }

  let rollbackFailures: (() => void) | undefined
  if (
    state.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES &&
    state.lastInjectedAt &&
    Date.now() - state.lastInjectedAt >= FAILURE_RESET_WINDOW_MS
  ) {
    const previousFailures = state.consecutiveFailures
    const lastInjectedAt = state.lastInjectedAt
    state.consecutiveFailures = 0
    rollbackFailures = () => {
      if (sessionStateStore.getExistingState(sessionID) === state &&
          state.lastInjectedAt === lastInjectedAt && state.consecutiveFailures === 0) {
        state.consecutiveFailures = previousFailures
      }
    }
    log(`[${HOOK_NAME}] Reset consecutive failures after recovery window`, {
      sessionID,
      failureResetWindowMs: FAILURE_RESET_WINDOW_MS,
    })
  }
  if (state.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
    log(`[${HOOK_NAME}] Skipped: max consecutive failures reached`, {
      sessionID,
      consecutiveFailures: state.consecutiveFailures,
    })
    return
  }

  const effectiveCooldown = CONTINUATION_COOLDOWN_MS * 2 ** Math.min(state.consecutiveFailures, 5)
  if (state.lastInjectedAt && Date.now() - state.lastInjectedAt < effectiveCooldown) {
    log(`[${HOOK_NAME}] Skipped: cooldown active`, {
      sessionID,
      effectiveCooldown,
      consecutiveFailures: state.consecutiveFailures,
    })
    return
  }

  let resolvedInfo: ResolvedMessageInfo | undefined
  let encounteredCompaction = false
  let latestMessageWasCompaction = false
  try {
    const messageInfoResult = await resolveLatestMessageInfo(ctx, sessionID, prefetchedMessages)
    resolvedInfo = messageInfoResult.resolvedInfo
    encounteredCompaction = messageInfoResult.encounteredCompaction
    latestMessageWasCompaction = messageInfoResult.latestMessageWasCompaction
  } catch (error) {
    const loggedError = error instanceof Error ? { name: error.name, message: error.message } : String(error)
    log(`[${HOOK_NAME}] Failed to fetch messages for agent check`, { sessionID, error: loggedError })
  }

  if (latestMessageWasCompaction) {
    log(`[${HOOK_NAME}] Skipped: latest message is a compaction marker`, { sessionID })
    return
  }

  const sessionAgent = getSessionAgent(sessionID)
  if (!resolvedInfo?.agent && sessionAgent) {
    resolvedInfo = { ...resolvedInfo, agent: sessionAgent }
  }

  const acknowledgedCompaction = resolvedInfo?.agent
    ? acknowledgeCompactionGuard(state, observedCompactionEpoch)
    : false
  const compactionGuardActive = isCompactionGuardActive(state, Date.now())

  log(`[${HOOK_NAME}] Agent check`, {
    sessionID,
    agentName: resolvedInfo?.agent,
    skipAgents,
    compactionGuardActive,
    observedCompactionEpoch,
    currentCompactionEpoch: state.recentCompactionEpoch,
    acknowledgedCompaction,
  })

  const resolvedAgentName = resolvedInfo?.agent
  if (resolvedAgentName && skipAgents.some((s) => getAgentConfigKey(s) === getAgentConfigKey(resolvedAgentName))) {
    log(`[${HOOK_NAME}] Skipped: agent in skipAgents list`, { sessionID, agent: resolvedAgentName })
    return
  }
  if ((compactionGuardActive || encounteredCompaction) && !resolvedInfo?.agent) {
    log(`[${HOOK_NAME}] Skipped: compaction occurred but no agent info resolved`, { sessionID })
    return
  }
  if (compactionGuardActive) {
    log(`[${HOOK_NAME}] Skipped: compaction guard still armed for current epoch`, {
      sessionID,
      observedCompactionEpoch,
      currentCompactionEpoch: state.recentCompactionEpoch,
    })
    return
  }

  if (isContinuationStopped?.(sessionID)) {
    log(`[${HOOK_NAME}] Skipped: continuation stopped for session`, { sessionID })
    return
  }

  const continuationPermit = await captureContinuationPermit(ctx, sessionID, {
    kind: "todos",
    keys: todos
      .filter((todo) => todo.status !== "completed" && todo.status !== "cancelled")
      .map((todo) => todo.content)
      .sort(),
  })
  if (!continuationPermit) {
    log(`[${HOOK_NAME}] Skipped: no permit to continue this session`, { sessionID, incompleteCount })
    return
  }
  const eligibleTodos =
    continuationPermit.kind === "scoped" && continuationPermit.lease.plan.kind === "todos"
      ? todos.filter(
          (todo) =>
            continuationPermit.lease.plan.kind === "todos" && continuationPermit.lease.plan.keys.includes(todo.content),
        )
      : todos
  const eligibleCount = getIncompleteCount(eligibleTodos)
  if (!eligibleCount) {
    log(`[${HOOK_NAME}] Skipped: the permit covers none of the open todos`, { sessionID, incompleteCount })
    return
  }
  if (transferOwnerWork && sessionStateStore.getExistingState(sessionID) !== state) {
    log(`[${HOOK_NAME}] Skipped: the session's state was replaced during the checks`, { sessionID })
    return
  }

  const reminder = decideTodoReminder(sessionID, "countdown")
  if (reminder === "refuse") {
    rollbackFailures?.()
    if (state.countdownTimer !== undefined) sessionStateStore.cancelCountdown(sessionID)
    return
  }
  const progressUpdate = sessionStateStore.trackContinuationProgress(sessionID, eligibleCount, eligibleTodos)
  if (state.continuationBlockReason) {
    log(`[${HOOK_NAME}] Skipped: continuation paused at turn boundary`, {
      sessionID,
      reason: state.continuationBlockReason,
      hasProgressed: progressUpdate.hasProgressed,
    })
    return
  }
  if (shouldStopForStagnation({ sessionID, incompleteCount, progressUpdate })) {
    return
  }
  startCountdown({
    ctx,
    sessionID,
    incompleteCount: eligibleCount,
    total: eligibleTodos.length,
    resolvedInfo,
    backgroundManager,
    skipAgents,
    extraInstructions,
    sessionStateStore,
    isContinuationStopped,
    continuationPermit,
    onReminderRefused: () => {
      if (progressUpdate.rollback?.()) rollbackFailures?.()
    },
    transferOwnerWork,
  })
}
