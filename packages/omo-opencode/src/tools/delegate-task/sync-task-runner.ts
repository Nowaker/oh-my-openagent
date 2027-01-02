import { isForkSubagent } from "./fork-subagent"
import type { TaskToastManager } from "../../features/task-toast-manager/manager"
import type { ModelFallbackInfo } from "../../features/task-toast-manager/types"
import type { ModelFallbackState } from "../../hooks/model-fallback/hook"
import type { FallbackEntry } from "../../shared/model-requirements"
import { shouldRetryError } from "../../shared/model-error-classifier"
import { hasRuntimeFallbackRecoveryOwner } from "../../shared/runtime-fallback-recovery"
import { getDeliverableTag } from "./constants"
import type { ExecutorContext, ParentContext } from "./executor-types"
import { buildRecoveredSyncTaskCompletion, buildSyncTaskCompletion } from "./sync-completion-message"
import { shouldAttemptPollErrorRecovery } from "./sync-poll-error-recovery"
import type { SyncTaskDeps } from "./sync-task-deps"
import { getNextSyncFallbackModel, retrySyncPromptWithFallbacks } from "./sync-task-fallback"
import {
  SYNC_POLL_SILENT,
  handOffSyncTask,
  isPollHandover,
  startForegroundHandoffTimer,
} from "./sync-foreground-handoff"
import type { DelegatedModelConfig, DelegateTaskArgs, ToolContextWithMetadata } from "./types"

type SyncTaskRunnerInput = {
  readonly args: DelegateTaskArgs
  readonly ctx: ToolContextWithMetadata
  readonly executorCtx: ExecutorContext
  readonly parentContext: ParentContext
  readonly agentToUse: string
  readonly categoryModel: DelegatedModelConfig | undefined
  readonly fallbackChain: FallbackEntry[] | undefined
  readonly deps: SyncTaskDeps
  readonly sessionID: string
  /** A fork child's copied message count; only messages after it are the child's. */
  readonly anchorMessageCount?: number
  readonly spawnDepth: number
  readonly rootSessionID: string
  readonly taskId: string
  readonly startTime: Date
  readonly syncPollTimeoutMs: number | undefined
  readonly systemContent: string | undefined
  readonly toastManager: TaskToastManager | undefined
  readonly modelInfo: ModelFallbackInfo | undefined
  readonly registerSyncSession: (newSessionID: string) => Promise<void>
  readonly publishSyncMetadata: (
    currentSessionID: string,
    currentModel: DelegatedModelConfig | undefined,
    spawnDepth: number,
  ) => Promise<void>
  readonly cleanupRetrySession: (currentSessionID: string) => void
  readonly setSyncSessionID: (currentSessionID: string) => void
  /** Called once the child was handed to the background, so the caller leaves its session running. */
  readonly onHandedOff?: () => void
  /** The model whose concurrency slot the caller holds for the child. */
  readonly heldSlot?: string
  /** Called once that slot went along to the background task, so the caller no longer releases it. */
  readonly onSlotHandedOver?: () => void
}

function addRetryTaskToast(input: {
  readonly args: DelegateTaskArgs
  readonly agentToUse: string
  readonly sessionID: string
  readonly taskId: string
  readonly toastManager: TaskToastManager | undefined
  readonly modelInfo: ModelFallbackInfo | undefined
}): void {
  if (!input.toastManager) return
  input.toastManager.addTask({
    id: input.taskId,
    sessionID: input.sessionID,
    description: input.args.description,
    agent: input.agentToUse,
    isBackground: false,
    category: input.args.category,
    skills: input.args.load_skills,
    modelInfo: input.modelInfo,
  })
}

function shouldRetryPollErrorWithFallback(pollError: string, statusCode: number | undefined, deps: SyncTaskDeps): boolean {
  // The runtime fallback goes by the status too, and then sends the child on in its own session.
  const errorInfo = { message: pollError, statusCode: hasRuntimeFallbackRecoveryOwner() ? undefined : statusCode }
  return shouldRetryError(errorInfo) || (deps.isProviderExhaustionFallbackEligible?.(errorInfo) ?? false)
}

export async function runSyncTaskLoop(input: SyncTaskRunnerInput): Promise<string> {
  const {
    args,
    ctx,
    executorCtx,
    parentContext,
    agentToUse,
    fallbackChain,
    deps,
    spawnDepth,
    taskId,
    startTime,
    syncPollTimeoutMs,
    systemContent,
    toastManager,
    modelInfo,
    registerSyncSession,
    publishSyncMetadata,
    cleanupRetrySession,
    setSyncSessionID,
  } = input
  const { client, directory, sisyphusAgentConfig } = executorCtx
  const hasActiveChildBackgroundTasks = executorCtx.manager?.hasActiveChildTasks?.bind(executorCtx.manager)
  const hasPendingParentWake = executorCtx.manager?.hasPendingParentWake?.bind(executorCtx.manager)
  const deliverableTag = getDeliverableTag(agentToUse)
  let effectiveCategoryModel = input.categoryModel
  let anchorMessageCount = input.anchorMessageCount
  let fallbackState: ModelFallbackState | undefined =
    effectiveCategoryModel && fallbackChain?.length
      ? {
          providerID: effectiveCategoryModel.providerID,
          modelID: effectiveCategoryModel.modelID,
          fallbackChain,
          attemptCount: 0,
          pending: true,
        }
      : undefined
  let activeSessionID = input.sessionID

  while (true) {
    let promptError = await deps.sendSyncPrompt(client, {
      sessionID: activeSessionID,
      agentToUse,
      args,
      systemContent,
      directory,
      toastManager,
      taskId,
      sisyphusAgentConfig,
      categoryModel: effectiveCategoryModel,
    })
    if (promptError) {
      const promptResult = await retrySyncPromptWithFallbacks({
        sessionID: activeSessionID,
        initialError: promptError,
        categoryModel: effectiveCategoryModel,
        fallbackChain,
        sendPrompt: async (fallbackModel) => {
          return deps.sendSyncPrompt(client, {
            sessionID: activeSessionID,
            agentToUse,
            args,
            systemContent,
            directory,
            toastManager,
            taskId,
            sisyphusAgentConfig,
            categoryModel: fallbackModel,
          })
        },
      })

      promptError = promptResult.promptError
      effectiveCategoryModel = promptResult.categoryModel
      fallbackState = promptResult.fallbackState ?? fallbackState

      if (promptError) {
        return promptError
      }
    }

    const handoffTimer = startForegroundHandoffTimer(
      typeof executorCtx.manager?.adoptForegroundSession === "function" ? executorCtx.foregroundHandoffMs : undefined,
    )
    let errorStatus: number | undefined
    const pollError = await deps
      .pollSyncSession(
        ctx,
        client,
        {
          sessionID: activeSessionID,
          agentToUse,
          toastManager,
          taskId,
          maxAssistantTurns: executorCtx.syncMaxAssistantTurns,
          hasActiveChildBackgroundTasks,
          hasPendingParentWake,
          ...(anchorMessageCount !== undefined ? { anchorMessageCount } : {}),
          ...(handoffTimer.signal ? { handoffSignal: handoffTimer.signal } : {}),
          onErrorStatus: (status) => { errorStatus = status },
        },
        syncPollTimeoutMs,
      )
      .finally(handoffTimer.cancel)
    if (isPollHandover(pollError)) {
      const handover = await handOffSyncTask({
        manager: executorCtx.manager,
        sessionID: activeSessionID,
        parentSessionID: parentContext.sessionID,
        parentAgent: parentContext.agent,
        args,
        agentToUse,
        startTime,
        silent: pollError === SYNC_POLL_SILENT,
        abort: ctx.abort,
        leaveRunning: input.onHandedOff,
        rootSessionID: input.rootSessionID,
        ...(input.heldSlot !== undefined ? { heldSlot: input.heldSlot } : {}),
      })
      input.onSlotHandedOver?.()
      return handover
    }
    if (pollError) {
      if (shouldAttemptPollErrorRecovery(pollError)) {
        const recoveredResult = await deps.fetchSyncResult(client, activeSessionID, anchorMessageCount, {
          strictAbortRecovery: true,
          deliverableTag,
        })
        if (recoveredResult.ok) {
          return buildRecoveredSyncTaskCompletion({
            activeSessionID,
            agentToUse,
            args,
            effectiveCategoryModel,
            parentContext,
            startTime,
            textContent: recoveredResult.textContent,
          })
        }
      }

      const nextFallbackModel = shouldRetryPollErrorWithFallback(pollError, errorStatus, deps)
        ? getNextSyncFallbackModel(activeSessionID, fallbackState)
        : null
      if (!nextFallbackModel) {
        return pollError
      }

      cleanupRetrySession(activeSessionID)

      const retrySessionResult = await deps.createSyncSession(client, {
        parentSessionID: parentContext.sessionID,
        agentToUse,
        description: args.description,
        defaultDirectory: directory,
        category: args.category,
        categoryModel: nextFallbackModel,
        forkFromParent: isForkSubagent(args.subagent_type),
      })
      if (!retrySessionResult.ok) {
        return retrySessionResult.error
      }

      activeSessionID = retrySessionResult.sessionID
      anchorMessageCount = retrySessionResult.anchorMessageCount
      setSyncSessionID(activeSessionID)
      effectiveCategoryModel = nextFallbackModel
      await registerSyncSession(activeSessionID)
      addRetryTaskToast({
        args,
        agentToUse,
        sessionID: activeSessionID,
        taskId,
        toastManager,
        modelInfo,
      })
      await publishSyncMetadata(activeSessionID, effectiveCategoryModel, spawnDepth)
      continue
    }

    const result = await deps.fetchSyncResult(client, activeSessionID, anchorMessageCount, { deliverableTag })
    if (!result.ok) {
      return result.error
    }

    await publishSyncMetadata(activeSessionID, effectiveCategoryModel, spawnDepth)

    return buildSyncTaskCompletion({
      activeSessionID,
      agentToUse,
      args,
      effectiveCategoryModel,
      parentContext,
      startTime,
      textContent: result.textContent,
    })
  }
}
