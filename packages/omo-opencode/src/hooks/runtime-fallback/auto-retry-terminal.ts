import { log } from "../../shared/logger"
import { HOOK_NAME } from "./constants"
import type { HookDeps } from "./types"

// Deliberately absent from the internal-abort source list in auto-retry-abort.ts:
// this abort must reach the caller as a real cancellation, not a silent fallback handoff.
export const TERMINAL_ABORT_SOURCE = "session.timeout.fallback-exhausted"

export function createTerminalFallbackHandlers(
  deps: HookDeps,
  abortSessionRequest: (sessionID: string, source: string) => Promise<void>,
  clearSessionFallbackTimeout: (sessionID: string) => void,
) {
  const showWatchdogToast = async (sessionID: string, message: string) => {
    try {
      await deps.ctx.client.tui.showToast({
        body: { title: "Runtime fallback", message, variant: "warning", duration: 3000 },
      })
    } catch (error) {
      log(`[${HOOK_NAME}] Session fallback watchdog toast failed`, { sessionID, error: String(error) })
    }
  }

  const failSessionFallbackTerminally = async (
    sessionID: string,
    stillOwnsRecovery: () => boolean,
    failure: { readonly reason: string; readonly attemptCount: number; readonly watchdogMessage?: string },
  ) => {
    if (!stillOwnsRecovery()) return

    clearSessionFallbackTimeout(sessionID)
    deps.sessionRetryInFlight.delete(sessionID)
    const wasAwaitingFallbackResult = deps.sessionAwaitingFallbackResult.delete(sessionID)
    const { reason, attemptCount, watchdogMessage = "Runtime fallback dispatch was not accepted" } = failure
    log(`[${HOOK_NAME}] Session fallback exhausted`, { sessionID, reason, attemptCount })

    // Leaving our internal abort marker would hide the next genuine cancellation.
    deps.internallyAbortedSessions.delete(sessionID)
    if (!wasAwaitingFallbackResult) return

    // Best effort, not awaited: a stuck toast must not prevent the terminal abort.
    if (!deps.config.notify_on_fallback) {
      void showWatchdogToast(sessionID, watchdogMessage)
    } else {
      void deps.ctx.client.tui
        .showToast({
          body: {
            title: "Model Fallback Failed",
            message: `No fallback model could be reached (${reason})`,
            variant: "error",
            duration: 5000,
          },
        })
        .catch((error: unknown) => {
          log(`[${HOOK_NAME}] Session fallback exhaustion toast failed`, { sessionID, error: String(error) })
        })
    }

    if (!stillOwnsRecovery()) {
      log(`[${HOOK_NAME}] Session fallback terminal abort skipped for superseded generation`, { sessionID })
      return
    }

    await abortSessionRequest(sessionID, TERMINAL_ABORT_SOURCE)
  }

  return { showWatchdogToast, failSessionFallbackTerminally }
}
