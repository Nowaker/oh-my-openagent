import type { AutoRetryDispatchOutcome, HookDeps } from "./types"
import { COMPACTION_WATCHDOG_BUDGET_MS, HOOK_NAME } from "./constants"
import { log } from "../../shared/logger"
import { getFallbackModelsForSession } from "./fallback-models"
import { canPrepareFallback, commitFallbackAttempt, prepareFallback } from "./fallback-state"
import { restoreFallbackState, snapshotFallbackState } from "./fallback-state-snapshot"
import { subagentSessions } from "../../features/claude-code-session-state"
import { getCompaction, recordCompactionEnd } from "../../shared/compaction-in-flight"
import { armWatchdog, cancelPendingWatchdog } from "./watchdog-timer"
import { createTerminalFallbackHandlers, TERMINAL_ABORT_SOURCE } from "./auto-retry-terminal"

// Below the attempt cap, canPrepareFallback fails only because every remaining model is cooling
// down or already used, which is what prepareFallback reports as "no available fallback models".
function wedgeReturnReason(fallbackModels: number, attemptCount: number, maxAttempts: number): string {
  if (fallbackModels === 0) return "no fallback models configured"
  return attemptCount >= maxAttempts ? "max fallback attempts reached" : "no available fallback models"
}

export function createFallbackTimeoutHelpers(
  deps: HookDeps,
  abortSessionRequest: (sessionID: string, source: string) => Promise<void>,
  autoRetryWithFallback: (
    sessionID: string,
    newModel: string,
    resolvedAgent: string | undefined,
    source: string,
    awaitAdmission?: boolean,
  ) => Promise<AutoRetryDispatchOutcome>,
) {
  const { config, options, sessionStates, sessionRetryInFlight, sessionFallbackTimeouts, pluginConfig } = deps
  const sessionResolvedAgents = new Map<string, string>()
  const preAdmissionRefusals = new WeakMap<NonNullable<ReturnType<typeof sessionStates.get>>, number>()

  const clearSessionFallbackTimeout = (sessionID: string) => {
    cancelPendingWatchdog(sessionFallbackTimeouts, sessionID)
    sessionResolvedAgents.delete(sessionID)
  }

  const { showWatchdogToast, failSessionFallbackTerminally } = createTerminalFallbackHandlers(
    deps,
    abortSessionRequest,
    clearSessionFallbackTimeout,
  )

  const scheduleSessionFallbackTimeout = (sessionID: string, resolvedAgent?: string, delayOverride?: number) => {
    const timeoutMs = options?.session_timeout_ms ?? config.timeout_seconds * 1000
    if (!config.enabled || timeoutMs <= 0) {
      clearSessionFallbackTimeout(sessionID)
      return
    }
    const effectiveResolvedAgent = resolvedAgent ?? sessionResolvedAgents.get(sessionID)
    const wasSubagentSession = subagentSessions.has(sessionID)
    const fallbackState = sessionStates.get(sessionID)

    const onExpire = async () => {
      if (wasSubagentSession && !subagentSessions.has(sessionID)) {
        log(`[${HOOK_NAME}] Session fallback timeout skipped for completed subagent`, { sessionID })
        return
      }

      if (!fallbackState || sessionStates.get(sessionID) !== fallbackState) {
        log(`[${HOOK_NAME}] Session fallback timeout skipped for stale state generation`, {
          sessionID,
        })
        return
      }
      const state = fallbackState
      const attemptAtExpiry = state.attemptCount
      const stillOwnsExpiry = () => sessionStates.get(sessionID) === state && state.attemptCount === attemptAtExpiry

      const compaction = getCompaction(sessionID)
      if (compaction && !compaction.endedAt) {
        const elapsed = Date.now() - compaction.startedAt
        if (elapsed < COMPACTION_WATCHDOG_BUDGET_MS) {
          log(`[${HOOK_NAME}] compaction in flight; deferring session timeout (compaction-aware-timeout)`, {
            sessionID,
          })
          scheduleSessionFallbackTimeout(
            sessionID,
            effectiveResolvedAgent,
            Math.min(timeoutMs, COMPACTION_WATCHDOG_BUDGET_MS - elapsed),
          )
          return
        }
        log(
          `[${HOOK_NAME}] compaction watchdog budget exhausted; returning control without fallback (compaction-aware-timeout)`,
          {
            sessionID,
            elapsed,
            budgetMs: COMPACTION_WATCHDOG_BUDGET_MS,
          },
        )
        // Control goes back to the user and nothing retries, so ownership is released before any await:
        // the abort's own session.error must not find a retry in flight, and a toast that never settles
        // must not leave the session marked as owning recovery. The abort uses the terminal source so
        // it reaches the caller as a real cancellation, not a fallback handoff.
        deps.sessionAwaitingFallbackResult.delete(sessionID)
        sessionRetryInFlight.delete(sessionID)
        sessionResolvedAgents.delete(sessionID)
        deps.internallyAbortedSessions.delete(sessionID)
        await abortSessionRequest(sessionID, TERMINAL_ABORT_SOURCE)
        if (!stillOwnsExpiry() || getCompaction(sessionID)?.gen !== compaction.gen) return
        recordCompactionEnd(sessionID, compaction.gen)
        // Events caused by the abort can re-arm the watchdog while it is pending.
        clearSessionFallbackTimeout(sessionID)
        void showWatchdogToast(sessionID, "Compaction exceeded its watchdog budget")
        return
      }

      if (compaction?.endedAt) {
        const elapsed = Date.now() - compaction.endedAt
        if (elapsed < timeoutMs) {
          scheduleSessionFallbackTimeout(sessionID, effectiveResolvedAgent, timeoutMs - elapsed)
          return
        }
      }

      if (sessionRetryInFlight.has(sessionID)) {
        log(`[${HOOK_NAME}] Overriding in-flight retry due to session timeout`, { sessionID })
      }

      const fallbackModels = getFallbackModelsForSession(sessionID, effectiveResolvedAgent, pluginConfig)
      if (!canPrepareFallback(state, fallbackModels, config)) {
        // A timeout outside compaction is a deliberate wedge return: the stream
        // is considered stuck, so abort to return control to the user even when
        // no replacement can be prepared. This branch never dispatches.
        log(
          `[${HOOK_NAME}] fallback exhausted; aborting stuck session without replacement (fallback-exhausted-wedge-return)`,
          {
            sessionID,
            fallbackModels: fallbackModels.length,
          },
        )
        // An awaiting caller gets exactly one observable terminal abort (#6637);
        // without one, the stuck stream is returned with a plain timeout abort.
        const awaitingCaller = deps.sessionAwaitingFallbackResult.has(sessionID)
        if (!awaitingCaller) {
          await abortSessionRequest(sessionID, "session.timeout")
        }
        if (!stillOwnsExpiry()) return
        await failSessionFallbackTerminally(sessionID, stillOwnsExpiry, {
          reason: wedgeReturnReason(fallbackModels.length, state.attemptCount, config.max_fallback_attempts),
          attemptCount: state.attemptCount,
          watchdogMessage: "Runtime fallback could not prepare a replacement",
        })
        if (stillOwnsExpiry()) clearSessionFallbackTimeout(sessionID)
        // With nobody awaiting, the terminal path above stays silent; the user still learns once that
        // control came back, as on a refused dispatch.
        if (!awaitingCaller) await showWatchdogToast(sessionID, "Runtime fallback could not prepare a replacement")
        return
      }

      await abortSessionRequest(sessionID, "session.timeout")
      if (!stillOwnsExpiry()) {
        log(`[${HOOK_NAME}] Session fallback timeout skipped for stale state generation`, {
          sessionID,
        })
        return
      }
      sessionRetryInFlight.delete(sessionID)

      if (state.pendingFallbackModel) {
        state.pendingFallbackModel = undefined
      }
      state.pendingFallbackPromptMayHaveBeenAccepted = false
      const stateSnapshot = snapshotFallbackState(state)

      log(`[${HOOK_NAME}] Session fallback timeout reached`, {
        sessionID,
        timeoutSeconds: config.timeout_seconds,
        currentModel: state.currentModel,
      })

      const result = prepareFallback(sessionID, state, fallbackModels, config)
      if (!result.success || !result.newModel) {
        await failSessionFallbackTerminally(sessionID, stillOwnsExpiry, {
          reason: result.maxAttemptsReached ? "max fallback attempts reached" : "no available fallback models",
          attemptCount: state.attemptCount,
        })
        return
      }

      const preparedOwnership = {
        currentModel: state.currentModel,
        fallbackIndex: state.fallbackIndex,
        attemptCount: state.attemptCount,
      }

      const dispatchOutcome = await autoRetryWithFallback(
        sessionID,
        result.newModel,
        effectiveResolvedAgent,
        "session.timeout",
        true,
      )
      if (dispatchOutcome.accepted) {
        preAdmissionRefusals.delete(state)
        if (stillOwnsExpiry()) commitFallbackAttempt(state, { failedModel: stateSnapshot.currentModel, model: result.newModel,
          index: fallbackModels.indexOf(result.newModel) })
        return
      }

      // Identity alone is not ownership: a superseding retry can advance the same
      // FallbackState object without replacing it. Only the dispatch that still
      // owns exactly what prepareFallback produced may roll that preparation back.
      const stillOwnsPreparedState =
        sessionStates.get(sessionID) === state &&
        state.currentModel === preparedOwnership.currentModel &&
        state.fallbackIndex === preparedOwnership.fallbackIndex &&
        state.attemptCount === preparedOwnership.attemptCount
      if (!stillOwnsPreparedState) {
        log(`[${HOOK_NAME}] Session timeout fallback rejection skipped for superseded dispatch`, {
          sessionID,
        })
        return
      }

      restoreFallbackState(state, stateSnapshot)
      const refusals = (preAdmissionRefusals.get(state) ?? 0) + 1
      preAdmissionRefusals.set(state, refusals)

      log(`[${HOOK_NAME}] Session timeout fallback dispatch was not accepted`, {
        sessionID,
        status: dispatchOutcome.status,
        reason: dispatchOutcome.reason,
        preAdmissionRefusals: refusals,
      })

      if (dispatchOutcome.status === "history-unknown") {
        await showWatchdogToast(sessionID, "Runtime fallback blocked: prompt history could not be verified")
        return
      }

      if (refusals >= config.max_fallback_attempts) {
        preAdmissionRefusals.delete(state)
        await failSessionFallbackTerminally(sessionID, stillOwnsExpiry, {
          reason: "fallback dispatch remained blocked before admission",
          attemptCount: state.attemptCount,
        })
        return
      }

      if (deps.sessionAwaitingFallbackResult.has(sessionID)) {
        scheduleSessionFallbackTimeout(sessionID, effectiveResolvedAgent)
        return
      }

      // Nobody awaits a retry, so this refusal ends the lifecycle: tell the user once.
      await showWatchdogToast(sessionID, "Runtime fallback dispatch was not accepted")
    }

    armWatchdog(sessionFallbackTimeouts, sessionID, {
      delayMs: delayOverride ?? timeoutMs,
      reserveOwnerWork: options?.reserveOwnerWork,
      onExpire,
    })
    if (effectiveResolvedAgent) sessionResolvedAgents.set(sessionID, effectiveResolvedAgent)
  }

  return {
    clearSessionFallbackTimeout,
    scheduleSessionFallbackTimeout,
  }
}
