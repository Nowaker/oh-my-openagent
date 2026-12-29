import type { PluginInput } from "@opencode-ai/plugin"
import { isAgentRegistered, resolveRegisteredAgentName } from "../../features/claude-code-session-state"
import { endedEarly } from "../../features/background-agent/session-stopped-on-error"
import { OwnerWorkAdmissionError, type ReserveOwnerWork } from "../../features/running-jobs/owner-idle"
import { stripAgentListSortPrefix } from "../../shared/agent-display-names"
import { log } from "../../shared/logger"
import { createInternalAgentContinuationTextPart, resolveInheritedPromptTools } from "../../shared"
import { isAmbiguousPostDispatchPromptFailure } from "../../shared/prompt-failure-classifier"
import { lastTurnMessage, readLastTurnMessages } from "../shared/last-turn-messages"
import { dispatchInternalPrompt, isInternalPromptDispatchAccepted } from "../shared/prompt-async-gate"
import { CONTINUATION_COOLDOWN_MS } from "./idle-constants"
import { HOOK_NAME } from "./hook-name"
import { BOULDER_CONTINUATION_PROMPT } from "./system-reminder-templates"
import { markContinuationInjectedAwaitingToolProgress } from "./tool-progress"
import { resolveRecentPromptContextForSession } from "./recent-model-resolver"
import type { BackgroundTaskStatusProvider, SessionState } from "./types"
import {
  captureContinuationPermit,
  continuationPermitCurrent,
} from "../../features/run-continuation-state/host-authority"
import { readBoulderState } from "../../features/boulder-state"

export type BoulderContinuationResult =
  "injected" | "skipped_active_session" | "skipped_background_tasks" | "skipped_agent_unavailable" | "skipped_ended_turn" | "failed"

const ACTIVE_BACKGROUND_TASK_STATUSES = new Set(["pending", "running"])

export async function injectBoulderContinuation(input: {
  ctx: PluginInput
  sessionID: string
  planName: string
  remaining: number
  total: number
  agent?: string
  worktreePath?: string
  preferredTaskSessionId?: string
  preferredTaskTitle?: string
  backgroundManager?: BackgroundTaskStatusProvider
  sessionState: SessionState
  idleSettleMs?: number
  reserveDispatch?: ReserveOwnerWork
}): Promise<BoulderContinuationResult> {
  const {
    ctx,
    sessionID,
    planName,
    remaining,
    total,
    agent,
    worktreePath,
    preferredTaskSessionId,
    preferredTaskTitle,
    backgroundManager,
    sessionState,
    idleSettleMs,
  } = input

  const hasRunningBgTasks = backgroundManager
    ? backgroundManager
        .getTasksByParentSession(sessionID)
        .some((t: { status: string }) => ACTIVE_BACKGROUND_TASK_STATUSES.has(t.status))
    : false

  if (hasRunningBgTasks) {
    log(`[${HOOK_NAME}] Skipped injection: background tasks running`, { sessionID })
    return "skipped_background_tasks"
  }

  const boulder = readBoulderState(ctx.directory)
  const permit = await captureContinuationPermit(ctx, sessionID, {
    kind: "boulder",
    workId: boulder?.active_work_id ?? "",
  })
  if (!permit || !(await continuationPermitCurrent(ctx, sessionID, permit))) return "skipped_active_session"

  const worktreeContext = worktreePath ? `\n\n[Worktree: ${worktreePath}]` : ""
  const preferredSessionContext = preferredTaskSessionId
    ? `\n\n[Preferred reuse session for current top-level plan task${preferredTaskTitle ? `: ${preferredTaskTitle}` : ""}: ${preferredTaskSessionId}]`
    : ""
  const prompt =
    BOULDER_CONTINUATION_PROMPT.replace(/{PLAN_NAME}/g, planName) +
    `\n\n[Status: ${total - remaining}/${total} completed, ${remaining} remaining]` +
    preferredSessionContext +
    worktreeContext
  const resolvedContinuationAgent = resolveRegisteredAgentName(
    agent ?? (isAgentRegistered("atlas") ? "atlas" : undefined),
  )
  const continuationAgent = resolvedContinuationAgent
    ? stripAgentListSortPrefix(resolvedContinuationAgent)
    : resolvedContinuationAgent

  if (!continuationAgent || !isAgentRegistered(continuationAgent)) {
    log(`[${HOOK_NAME}] Skipped injection: continuation agent unavailable`, {
      sessionID,
      agent: continuationAgent ?? agent ?? "unknown",
    })
    return "skipped_agent_unavailable"
  }

  try {
    log(`[${HOOK_NAME}] Injecting boulder continuation`, { sessionID, planName, remaining })

    const promptContext = await resolveRecentPromptContextForSession(ctx, sessionID)
    const inheritedTools = resolveInheritedPromptTools(sessionID, promptContext.tools)

    const launchModel = promptContext.model
      ? { providerID: promptContext.model.providerID, modelID: promptContext.model.modelID }
      : undefined
    const launchVariant = promptContext.model?.variant
    let endedByPerson = false

    const promptResult = await dispatchInternalPrompt({
      mode: "async",
      client: ctx.client,
      sessionID,
      source: HOOK_NAME,
      settleMs: idleSettleMs,
      queueBehavior: "defer",
      ...(input.reserveDispatch ? { reserveDispatch: input.reserveDispatch } : {}),
      semanticDedupeHoldMs: CONTINUATION_COOLDOWN_MS,
      // The engine can store that a person ended the turn after the session went idle, so this is read last. A history
      // that cannot be read sends nothing either; the retry reads it again.
      shouldDispatch: async () => {
        if (!(await continuationPermitCurrent(ctx, sessionID, permit))) return false
        const messages = await readLastTurnMessages(ctx, sessionID)
        endedByPerson = messages !== "unreadable" && endedEarly(lastTurnMessage(messages)?.info) !== undefined
        return messages !== "unreadable" && !endedByPerson
      },
      input: {
        path: { id: sessionID },
        body: {
          agent: continuationAgent,
          ...(launchModel ? { model: launchModel } : {}),
          ...(launchVariant ? { variant: launchVariant } : {}),
          ...(inheritedTools ? { tools: inheritedTools } : {}),
          parts: [createInternalAgentContinuationTextPart(prompt, "boulder-continuation")],
        },
        query: { directory: ctx.directory },
      },
    })
    if (promptResult.status === "failed") {
      if (promptResult.error instanceof OwnerWorkAdmissionError) throw promptResult.error
      if (isAmbiguousPostDispatchPromptFailure(promptResult)) {
        sessionState.promptFailureCount = 0
        markContinuationInjectedAwaitingToolProgress(sessionState)
        log(`[${HOOK_NAME}] Boulder continuation prompt failed after dispatch may have been accepted`, {
          sessionID,
          error: String(promptResult.error),
        })
        return "injected"
      }
      throw promptResult.error
    }
    if (endedByPerson) {
      log(`[${HOOK_NAME}] Skipped injection: a person ended the last turn`, { sessionID })
      return "skipped_ended_turn"
    }
    if (!isInternalPromptDispatchAccepted(promptResult)) {
      log(`[${HOOK_NAME}] Boulder continuation skipped by promptAsync gate`, {
        sessionID,
        status: promptResult.status,
      })
      return "skipped_active_session"
    }

    sessionState.promptFailureCount = 0
    markContinuationInjectedAwaitingToolProgress(sessionState)
    log(`[${HOOK_NAME}] Boulder continuation injected`, { sessionID })
    return "injected"
  } catch (err) {
    if (err instanceof OwnerWorkAdmissionError) throw err
    const errorText = err instanceof Error ? String(err) : String(err)
    sessionState.promptFailureCount += 1
    sessionState.lastFailureAt = Date.now()
    log(`[${HOOK_NAME}] Boulder continuation failed`, {
      sessionID,
      error: errorText,
      promptFailureCount: sessionState.promptFailureCount,
    })
    return "failed"
  }
}
