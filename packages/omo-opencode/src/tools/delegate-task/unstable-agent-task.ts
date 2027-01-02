import type { DelegateTaskArgs, ToolContextWithMetadata, DelegatedModelConfig } from "./types"
import type { ExecutorContext, ParentContext, SessionMessage } from "./executor-types"
import type { FallbackEntry } from "../../shared/model-requirements"
import { DEFAULT_SYNC_POLL_TIMEOUT_MS, getTimingConfig, resolveSyncPollBudgetMs } from "./timing"
import { buildTaskPrompt } from "./prompt-builder"
import { answerInTime } from "./answer-in-time"
import { CONTINUES_IN_BACKGROUND } from "./background-handover"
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

/** How long one pause of the child may hold the parent; after it the call returns and the background manager reports the result. */
const PAUSED_CHILD_HOLD_MS = 2 * 60_000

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
  followedFrom?: string,
): Promise<string> {
  const { manager, client, syncPollTimeoutMs, sisyphusAgentConfig } = executorCtx
  let cleanupReason: string | undefined
  let launchedTaskID: string | undefined
  const waiting = Promise.withResolvers<void>()
  /** The child's session now, once it has one. */
  let knownSessionID: string | undefined
  /** The model the child runs on now: a retry moves it to a fallback. */
  const modelNow = () => (launchedTaskID === undefined ? undefined : manager.getTask(launchedTaskID)?.model) ?? categoryModel
  const modelName = () => {
    const model = modelNow()
    return model ? `${model.providerID}/${model.modelID}` : actualModel
  }
  const abortedText = (): string =>
    `Task aborted (was running in background mode).${knownSessionID ? `\n\nSession ID: ${knownSessionID}` : ""}`

  /** What the call returns when it stops waiting: the task goes on, unless the call was aborted since it last looked. */
  const continuesInBackground = (taskID: string, why: string): string => {
    if (ctx.abort?.aborted) {
      cleanupReason = "Parent aborted while monitoring unstable background task"
      return abortedText()
    }
    return `${CONTINUES_IN_BACKGROUND}

${why}

There is no result yet. The task was not stopped: it goes on as \`${taskID}\`, and its result arrives by itself as a background task notification. Do not poll, and do not launch this work a second time.
- Read what it has written so far: \`background_output(task_id="${taskID}", full_session=true)\`

Agent: ${agentToUse}${args.category ? ` (category: ${args.category})` : ""}
Model: ${modelName()}

${buildTaskMetadataBlock({ sessionId: knownSessionID, backgroundTaskId: taskID, agent: agentToUse, category: args.category })}`
  }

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
      followedFrom,
      fallbackChain,
      skills: args.load_skills.length > 0 ? args.load_skills : undefined,
      skillContent: systemContent,
      category: args.category,
      sessionPermission: QUESTION_DENIED_SESSION_PERMISSION,
      waitedFor: waiting.promise,
    })
    launchedTaskID = task.id

    const timing = getTimingConfig()
    const waitStart = Date.now()
    knownSessionID = task.sessionId
    while (!knownSessionID && Date.now() - waitStart < timing.WAIT_FOR_SESSION_TIMEOUT_MS) {
      if (ctx.abort?.aborted) {
        cleanupReason = "Parent aborted while waiting for unstable task session start"
        return `Task aborted while waiting for session to start.\n\nTask ID: ${task.id}`
      }
      await new Promise((resolve) => setTimeout(resolve, timing.WAIT_FOR_SESSION_INTERVAL_MS))
      const updated = manager.getTask(task.id)
      knownSessionID = updated?.sessionId
    }
    if (!knownSessionID) {
      const { status, error } = manager.getTask(task.id) ?? task
      if (status !== "pending" && status !== "running") {
        throw new Error(`Task failed to start. Task ID: ${task.id}, Status: ${status}${error ? `, Error: ${error}` : ""}`)
      }
      return continuesInBackground(task.id, `It has not started after ${formatDuration(new Date(waitStart))}: it may be waiting for a free slot.`)
    }

    /** The child's session now: a retry on a fallback model runs in a session of its own. */
    let sessionID = knownSessionID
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
    /** The last poll found the child idle with a finished turn. */
    let answered = false
    /** The child's own subagents still run, or one's result is on its way to it: it goes on after this turn. */
    const childGoesOn = () => manager.hasActiveChildTasks?.(sessionID) || manager.hasPendingParentWake?.(sessionID)
    /** Also by a person: then what it had written comes back, marked as such. */
    const settled = () => {
      const { status, stoppedByPerson } = manager.getTask(task.id) ?? task
      return status === "completed" || stoppedByPerson === true
    }
    const failure = () => {
      const { status, error } = manager.getTask(task.id) ?? task
      if (settled()) return undefined
      return status === "interrupt" || status === "error" || status === "cancelled" ? { status, error } : undefined
    }
    const failedText = ({ status, error }: { status: string; error?: string }) => `SUPERVISED TASK FAILED (${status})

Task was interrupted/failed while running in monitored background mode.
${error ? `Error: ${error}` : ""}

Duration: ${formatDuration(startTime)}
Agent: ${agentToUse}${args.category ? ` (category: ${args.category})` : ""}
Model: ${modelName()}

The task session may contain partial results.

${taskMetadataBlock()}`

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
    /** The child's messages for the result, unless it goes on after all, on a retry or for a subagent, or none came in time. */
    const readAnswer = async (): Promise<SessionMessage[] | "goes-on" | "unread"> => {
      const response = await answerInTime(client.session.messages({ path: { id: sessionID } }))
      if (retried() || childGoesOn()) return "goes-on"
      if (response === undefined) return "unread"
      return normalizeSDKResponse(response, [] as SessionMessage[], { preferResponseOnMissingData: true })
    }
    let messages: SessionMessage[] | "goes-on" | "unread" | undefined

    const timeoutBudgetMs = resolveSyncPollBudgetMs(syncPollTimeoutMs, DEFAULT_SYNC_POLL_TIMEOUT_MS)
    while (clock.elapsedMs() < timeoutBudgetMs) {
      if (ctx.abort?.aborted) {
        cleanupReason = "Parent aborted while monitoring unstable background task"
        return abortedText()
      }

      const currentTask = manager.getTask(task.id)
      if (currentTask?.sessionId && currentTask.sessionId !== sessionID) {
        sessionID = knownSessionID = currentTask.sessionId
        attemptID = currentTask.currentAttemptID
        stuck = false
        answered = false
        stablePolls = 0
        lastMark = undefined
        await publishSession()
      }
      terminalStatus = failure()
      if (terminalStatus) break
      if (settled() && !childGoesOn()) {
        messages = await readAnswer()
        if (messages !== "goes-on") {
          completedDuringMonitoring = true
          break
        }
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
      if (clock.pausedForMs() >= PAUSED_CHILD_HOLD_MS) {
        return continuesInBackground(task.id, `${pausedAtTimeout(sessionID, pause).trimStart()} It goes on when the pause ends.`)
      }
      if (sessionStatus && (sessionStatus.type !== "idle" || pause !== undefined)) {
        stuck = false
        answered = false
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
      if (childGoesOn()) {
        stuck = false
        answered = false
        stablePolls = 0
        lastMark = undefined
        continue
      }
      // Idle without a single message: its prompt has not arrived yet, so there is nothing to call finished.
      if (msgs.length === 0) continue
      // The newest messages, not their count, show progress: a limited read stops counting at its limit.
      const progress = idleProgress(msgs)
      stuck = progress.unfinished && progress.mark === lastMark
      answered = !progress.unfinished && msgs.some((message) => message.info?.role === "assistant")

      if (progress.mark !== lastMark) {
        stablePolls = 0
        lastMark = progress.mark
        markSince = Date.now()
      } else if (!progress.unfinished) {
        stablePolls++
        if (stablePolls >= timingCfg.STABILITY_POLLS_REQUIRED) {
          messages = await readAnswer()
          if (messages === "goes-on") continue
          completedDuringMonitoring = true
          break
        }
      } else if (Date.now() - markSince >= UNFINISHED_STEP_IDLE_MS) {
        // A child that stays idle on an unfinished turn stopped there; its partial answer is the result, marked as such.
        messages = await readAnswer()
        if (messages === "goes-on") continue
        completedDuringMonitoring = true
        stoppedMidTurn = true
        break
      }
    }

    // A child that ended just as the wait did has a result to return. A failure the manager knows of comes before an
    // answer read earlier.
    terminalStatus ??= failure()
    if (!terminalStatus && !retried() && !childGoesOn() && (answered || settled())) {
      completedDuringMonitoring = true
    }

    // A limit as short as the bound ends the wait first; what the child had written is still worth returning.
    if (stuck && !terminalStatus && !completedDuringMonitoring) {
      completedDuringMonitoring = true
      stoppedMidTurn = true
    }
    if (completedDuringMonitoring && !Array.isArray(messages) && messages !== "unread") messages = await readAnswer()
    // The last read took time: a failure known by now still comes first.
    terminalStatus ??= failure()
    if (terminalStatus) return failedText(terminalStatus)
    if (messages === "unread") {
      return continuesInBackground(task.id, "Its messages could not be read in time, although it seems to have finished.")
    }

    if (!completedDuringMonitoring || !Array.isArray(messages)) {
      return continuesInBackground(
        task.id,
        `It did not finish in the ${formatDuration(startTime)} this call waits for it (\`background_task.syncPollTimeoutMs\`). It may hang or only be slow: you decide whether to stop it with \`background_cancel(taskId="${task.id}")\`.${pausedAtTimeout(sessionID, clock.pause())}`,
      )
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
    if (ctx.abort?.aborted) cleanupReason = "Parent aborted while monitoring unstable background task"
    const launched = cleanupReason !== undefined || launchedTaskID === undefined ? undefined : manager.getTask(launchedTaskID)
    if (launched && (launched.status === "pending" || launched.status === "running")) {
      return continuesInBackground(launched.id, `This call could not go on waiting for it: ${error instanceof Error ? error.message : String(error)}`)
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
    waiting.resolve()
  }
}
