import type { DelegateTaskArgs, ToolContextWithMetadata, DelegatedModelConfig } from "./types"
import type { ExecutorContext, ParentContext, SessionMessage } from "./executor-types"
import type { FallbackEntry } from "../../shared/model-requirements"
import { DEFAULT_SYNC_POLL_TIMEOUT_MS, getTimingConfig, resolveSyncPollBudgetMs } from "./timing"
import { buildTaskPrompt } from "./prompt-builder"
import { cancelUnstableAgentTask } from "./cancel-unstable-agent-task"
import { publishToolMetadata } from "../../features/tool-metadata-store"
import { formatDuration } from "./time-formatter"
import { formatDetailedError } from "./error-formatting"
import { getSessionTools } from "../../shared/session-tools-store"
import { normalizeSDKResponse } from "../../shared"
import { pausedAtTimeout, readHoldingPause, startChildWaitClock } from "../../features/background-agent/child-pause"
import {
  CHILD_HISTORY_WINDOW,
  endedEarlyNote,
  idleProgress,
  UNFINISHED_STEP_IDLE_MS,
} from "../../features/background-agent/session-stopped-on-error"
import { QUESTION_DENIED_SESSION_PERMISSION } from "../../shared/question-denied-session-permission"
import { resolveMetadataModel } from "./resolve-metadata-model"
import { buildTaskMetadataBlock } from "../../features/tool-metadata-store/task-metadata-contract"
import { getPersistedBackgroundTaskDescription } from "./background-task-description"

export async function executeUnstableAgentTask(
  args: DelegateTaskArgs,
  ctx: ToolContextWithMetadata,
  executorCtx: ExecutorContext,
  parentContext: ParentContext,
  agentToUse: string,
  categoryModel: DelegatedModelConfig | undefined,
  systemContent: string | undefined,
  actualModel: string | undefined,
  fallbackChain?: FallbackEntry[],
): Promise<string> {
  const { manager, client, syncPollTimeoutMs, sisyphusAgentConfig } = executorCtx
  let cleanupReason: string | undefined
  let launchedTaskID: string | undefined

  try {
    const tddEnabled = sisyphusAgentConfig?.tdd
    const effectivePrompt = buildTaskPrompt(args.prompt, agentToUse, tddEnabled)
    const persistedDescription = getPersistedBackgroundTaskDescription(args, agentToUse)
    const task = await manager.launch({
      description: persistedDescription,
      prompt: effectivePrompt,
      agent: agentToUse,
      parentSessionId: parentContext.sessionID,
      parentMessageId: parentContext.messageID,
      parentModel: parentContext.model,
      parentAgent: parentContext.agent,
      parentTools: getSessionTools(parentContext.sessionID),
      model: categoryModel,
      fallbackChain,
      skills: args.load_skills.length > 0 ? args.load_skills : undefined,
      skillContent: systemContent,
      category: args.category,
      sessionPermission: QUESTION_DENIED_SESSION_PERMISSION,
    })
    launchedTaskID = task.id

    const timing = getTimingConfig()
    const waitStart = Date.now()
    let startedSessionID = task.sessionId
    while (!startedSessionID && Date.now() - waitStart < timing.WAIT_FOR_SESSION_TIMEOUT_MS) {
      if (ctx.abort?.aborted) {
        cleanupReason = "Parent aborted while waiting for unstable task session start"
        return `Task aborted while waiting for session to start.\n\nTask ID: ${task.id}`
      }
      await new Promise((resolve) => setTimeout(resolve, timing.WAIT_FOR_SESSION_INTERVAL_MS))
      const updated = manager.getTask(task.id)
      startedSessionID = updated?.sessionId
    }
    if (!startedSessionID) {
      cleanupReason = "Unstable task session start timed out before session became available"
      return formatDetailedError(
        new Error(`Task failed to start within timeout (30s). Task ID: ${task.id}, Status: ${task.status}`),
        {
          operation: "Launch monitored background task",
          args,
          agent: agentToUse,
          category: args.category,
        },
      )
    }

    /** The child's session and model now: a retry on a fallback model runs in a session of its own. */
    let sessionID = startedSessionID
    const modelNow = () => manager.getTask(task.id)?.model ?? categoryModel
    const modelName = () => {
      const model = modelNow()
      return model ? `${model.providerID}/${model.modelID}` : actualModel
    }
    const publishSession = () => publishToolMetadata(ctx, {
      title: args.description,
      metadata: {
        prompt: args.prompt,
        agent: agentToUse,
        category: args.category,
        ...(args.requested_subagent_type !== undefined
          ? { requested_subagent_type: args.requested_subagent_type }
          : {}),
        load_skills: args.load_skills,
        description: args.description,
        run_in_background: args.run_in_background,
        taskId: sessionID,
        backgroundTaskId: task.id,
        sessionId: sessionID,
        command: args.command,
        model: resolveMetadataModel(modelNow(), parentContext.model),
      },
    })
    await publishSession()

    const taskMetadataBlock = () => buildTaskMetadataBlock({
      sessionId: sessionID,
      backgroundTaskId: task.id,
      agent: agentToUse,
      category: args.category,
    })

    const startTime = new Date()
    const timingCfg = getTimingConfig()
    const clock = startChildWaitClock()
    let lastMark: string | undefined
    let markSince = 0
    let stablePolls = 0
    let terminalStatus: { status: string; error?: string } | undefined
    let completedDuringMonitoring = false
    let stoppedMidTurn = false
    /** The child is idle on the same unfinished turn as a poll ago. */
    let stuck = false

    let attemptID = manager.getTask(task.id)?.currentAttemptID
    /** Between a failed model and its fallback the task has no session, and the failed one says nothing about it. */
    const retried = () => {
      const now = manager.getTask(task.id)
      return (
        now?.status === "pending" ||
        (now?.sessionId !== undefined && now.sessionId !== sessionID) ||
        (now?.currentAttemptID !== undefined && attemptID !== undefined && now.currentAttemptID !== attemptID)
      )
    }
    const failure = () => {
      const now = manager.getTask(task.id)
      return now?.status === "interrupt" || now?.status === "error" || now?.status === "cancelled"
        ? { status: now.status, error: now.error }
        : undefined
    }
    /** The child's messages for the result; undefined when a retry took over while they were read. */
    const readAnswer = async (): Promise<SessionMessage[] | undefined> => {
      const response = await client.session.messages({ path: { id: sessionID } })
      if (retried()) return undefined
      return normalizeSDKResponse(response, [] as SessionMessage[], { preferResponseOnMissingData: true })
    }
    let messages: SessionMessage[] | undefined

    const timeoutBudgetMs = resolveSyncPollBudgetMs(syncPollTimeoutMs, DEFAULT_SYNC_POLL_TIMEOUT_MS)
    while (clock.elapsedMs() < timeoutBudgetMs) {
      if (ctx.abort?.aborted) {
        cleanupReason = "Parent aborted while monitoring unstable background task"
        return `Task aborted (was running in background mode).\n\nSession ID: ${sessionID}`
      }

      const currentTask = manager.getTask(task.id)
      if (currentTask?.sessionId && currentTask.sessionId !== sessionID) {
        sessionID = currentTask.sessionId
        attemptID = currentTask.currentAttemptID
        stuck = false
        stablePolls = 0
        lastMark = undefined
        await publishSession()
      }
      terminalStatus = failure()
      if (terminalStatus) break
      if (currentTask?.status === "completed") {
        completedDuringMonitoring = true
        break
      }

      const remainingBudgetMs = timeoutBudgetMs - clock.elapsedMs()
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(timingCfg.POLL_INTERVAL_MS, Math.max(1, remainingBudgetMs))),
      )

      if (retried()) continue

      const statusResult = await client.session.status()
      const allStatuses = normalizeSDKResponse(statusResult, {} as Record<string, { type: string }>)
      const sessionStatus = allStatuses[sessionID]

      // A paused child is not done, though its status says idle: it goes on when the pause ends.
      const pause = readHoldingPause(sessionStatus, parentContext.sessionID)
      clock.observe(pause)
      if (sessionStatus && (sessionStatus.type !== "idle" || pause !== undefined)) {
        stuck = false
        stablePolls = 0
        lastMark = undefined
        continue
      }

      if (clock.elapsedMs() < timingCfg.MIN_STABILITY_TIME_MS) continue

      const messagesCheck = await client.session.messages({ path: { id: sessionID }, query: { limit: CHILD_HISTORY_WINDOW } })
      const msgs = normalizeSDKResponse(messagesCheck, [] as Parameters<typeof idleProgress>[0], {
        preferResponseOnMissingData: true,
      })
      if (retried()) continue
      // Idle without a single message: its prompt has not arrived yet, so there is nothing to call finished.
      if (msgs.length === 0) continue
      // The newest messages, not their count, show progress: a limited read stops counting at its limit.
      const progress = idleProgress(msgs)
      stuck = progress.unfinished && progress.mark === lastMark

      if (progress.mark !== lastMark) {
        stablePolls = 0
        lastMark = progress.mark
        markSince = Date.now()
      } else if (!progress.unfinished) {
        stablePolls++
        if (stablePolls >= timingCfg.STABILITY_POLLS_REQUIRED) {
          messages = await readAnswer()
          if (!messages) continue
          completedDuringMonitoring = true
          break
        }
      } else if (Date.now() - markSince >= UNFINISHED_STEP_IDLE_MS) {
        // A child that stays idle on an unfinished turn stopped there; its partial answer is the result, marked as such.
        messages = await readAnswer()
        if (!messages) continue
        completedDuringMonitoring = true
        stoppedMidTurn = true
        break
      }
    }

    // A limit as short as the bound ends the wait first; what the child had written is still worth returning.
    if (stuck && !terminalStatus && !completedDuringMonitoring) {
      completedDuringMonitoring = true
      stoppedMidTurn = true
    }
    if (completedDuringMonitoring && !messages) {
      messages = await readAnswer()
      completedDuringMonitoring = messages !== undefined
    }
    // A failure the manager knows of by now comes before an answer read earlier.
    terminalStatus ??= failure()

    if (terminalStatus) {
      const duration = formatDuration(startTime)
      return `SUPERVISED TASK FAILED (${terminalStatus.status})

Task was interrupted/failed while running in monitored background mode.
${terminalStatus.error ? `Error: ${terminalStatus.error}` : ""}

Duration: ${duration}
Agent: ${agentToUse}${args.category ? ` (category: ${args.category})` : ""}
Model: ${modelName()}

The task session may contain partial results.

${taskMetadataBlock()}`
    }

    if (!completedDuringMonitoring || !messages) {
      cleanupReason = "Monitored unstable background task exceeded timeout budget"
      const duration = formatDuration(startTime)
      return `SUPERVISED TASK TIMED OUT

Task did not reach a stable completion signal within the monitored timeout budget.${pausedAtTimeout(sessionID, clock.pause())}
Timeout budget: ${timeoutBudgetMs}ms

Duration: ${duration}
Agent: ${agentToUse}${args.category ? ` (category: ${args.category})` : ""}
Model: ${modelName()}

The task session may still contain partial results.

${taskMetadataBlock()}`
    }

    const assistantMessages = messages
      .filter((m) => m.info?.role === "assistant")
      .sort((a, b) => (b.info?.time?.created ?? 0) - (a.info?.time?.created ?? 0))

    // Read here rather than in the poll above, because the manager may have completed the task first.
    const { ended } = idleProgress(messages)

    if (assistantMessages.length === 0 && !stoppedMidTurn) {
      return `No assistant response found (task ran in background mode).\n\nSession ID: ${sessionID}`
    }

    let textContent = ""
    for (const msg of assistantMessages) {
      const textParts = msg.parts?.filter((p) => p.type === "text" || p.type === "reasoning") ?? []
      const content = textParts
        .map((p) => p.text ?? "")
        .filter(Boolean)
        .join("\n")
      if (content) {
        textContent = content
        break
      }
    }
    const duration = formatDuration(startTime)

    if (stoppedMidTurn || ended) {
      const why = ended
        ? endedEarlyNote(ended)
        : `The child stayed idle without finishing its turn, so the text below is what it had written and may be incomplete.
The task was not cancelled: the child may still go on and report its result later as a background notice.`
      return `SUPERVISED TASK STOPPED BEFORE ITS TURN WAS FINISHED

${why}

Session ID: ${sessionID}
Duration: ${duration}
Agent: ${agentToUse}${args.category ? ` (category: ${args.category})` : ""}
Model: ${modelName()}

---

PARTIAL RESULT:

${textContent || "(No text output)"}

${taskMetadataBlock()}`
    }

    return `SUPERVISED TASK COMPLETED SUCCESSFULLY

IMPORTANT: This model (${modelName()}) is marked as unstable/experimental.
Your run_in_background=false was automatically converted to background mode for reliability monitoring.

Duration: ${duration}
Agent: ${agentToUse}${args.category ? ` (category: ${args.category})` : ""}

MONITORING INSTRUCTIONS:
- The task was monitored and completed successfully
- If you observe this agent behaving erratically in future calls, actively monitor its progress
- Use background_cancel(task_id="...") to abort if the agent seems stuck or producing garbage output
- Do NOT retry automatically if you see this message - the task already succeeded

---

RESULT:

${textContent || "(No text output)"}

${taskMetadataBlock()}`
  } catch (error) {
    if (!cleanupReason) {
      cleanupReason = "exception"
    }
    if (error instanceof Error) {
      return formatDetailedError(error, {
        operation: "Launch monitored background task",
        args,
        agent: agentToUse,
        category: args.category,
      })
    }
    return formatDetailedError(error, {
      operation: "Launch monitored background task",
      args,
      agent: agentToUse,
      category: args.category,
    })
  } finally {
    if (cleanupReason) {
      await cancelUnstableAgentTask(manager, launchedTaskID, cleanupReason)
    }
  }
}
