import type { PluginInput } from "@opencode-ai/plugin"
import { log } from "../../shared/logger"
import { buildContinuationPrompt } from "./continuation-prompt-builder"
import { HOOK_NAME, ULTRAWORK_VERIFICATION_PROMISE } from "./constants"
import { injectContinuationPrompt } from "./continuation-prompt-injector"
import type { RalphLoopState } from "./types"
import { releasePromptAsyncReservation } from "../shared/prompt-async-gate"

type LoopStateController = {
  clear: () => boolean
  markVerificationPending: (sessionID: string) => RalphLoopState | null
  getState?: () => RalphLoopState | null
}

const verificationRetries = new WeakMap<LoopStateController, ReturnType<typeof setTimeout>>()
const verificationChecks = new WeakSet<LoopStateController>()

const ignoreBestEffortFailure = (): void => undefined

function showToastBestEffort(
  ctx: PluginInput,
  body: { title: string; message: string; variant: "error" | "info" | "success"; duration: number },
): void {
  try {
    void Promise.resolve(ctx.client.tui?.showToast?.({ body })).catch(ignoreBestEffortFailure)
  } catch {
    ignoreBestEffortFailure()
  }
}

export async function handleDetectedCompletion(
  ctx: PluginInput,
  input: {
    sessionID: string
    state: RalphLoopState
    loopState: LoopStateController
    directory: string
    apiTimeoutMs: number
    retryCount?: number
  },
): Promise<void> {
  const { sessionID, state, loopState, directory, apiTimeoutMs } = input

  if (state.ultrawork && !state.verification_pending) {
    const isCurrent = () => {
      if (!loopState.getState) return true
      const current = loopState.getState()
      return current?.active === true && current.session_id === sessionID && current.started_at === state.started_at &&
        current.iteration === state.iteration && !current.verification_pending
    }
    if (!isCurrent() || verificationChecks.has(loopState)) return
    clearTimeout(verificationRetries.get(loopState))
    verificationRetries.delete(loopState)
    const verificationState = { ...state, verification_pending: true, completion_promise: ULTRAWORK_VERIFICATION_PROMISE,
      verification_attempt_id: undefined, verification_attempt_started_at: undefined, verification_session_id: undefined }

    releasePromptAsyncReservation(sessionID, "ralph-loop:completion-detected", {
      reservedBy: HOOK_NAME,
    })
    verificationChecks.add(loopState)
    const promptResult = await injectContinuationPrompt(ctx, {
      sessionID,
      prompt: buildContinuationPrompt(verificationState),
      directory,
      apiTimeoutMs,
      shouldDispatch: isCurrent,
    }).finally(() => verificationChecks.delete(loopState))
    if (!isCurrent()) return
    if (promptResult.status === "deferred") {
      // The next message of a person makes the session idle again, which asks anew.
      if (promptResult.reason === "stopped") return
      const retryCount = Math.min((input.retryCount ?? 0) + 1, 16)
      if (loopState.getState) {
        const timer = setTimeout(() => {
          verificationRetries.delete(loopState)
          if (isCurrent()) void handleDetectedCompletion(ctx, { ...input, retryCount }).catch((error: unknown) => {
            log(`[${HOOK_NAME}] Verification retry failed`, { sessionID, error: String(error) })
          })
        }, retryCount <= 12 ? 1_000 : 5_000 * (retryCount - 12))
        timer.unref?.()
        verificationRetries.set(loopState, timer)
      }
      return
    }
    if (promptResult.status === "rejected") {
      log(`[${HOOK_NAME}] Failed to inject ultrawork verification prompt`, {
        sessionID,
        error: String(promptResult.error),
      })
      loopState.clear()
      showToastBestEffort(ctx, {
        title: "Ralph Loop Failed",
        message: `Verification dispatch rejected: ${String(promptResult.error)}`,
        variant: "error",
        duration: 5000,
      })
      return
    }

    if (!loopState.markVerificationPending(sessionID)) {
      log(`[${HOOK_NAME}] Failed to transition ultrawork loop to verification`, { sessionID })
      return
    }
    if (state.verification_session_id) {
      ctx.client.session.abort({ path: { id: state.verification_session_id } }).catch(ignoreBestEffortFailure)
    }
    showToastBestEffort(ctx, {
      title: "ULTRAWORK LOOP",
      message: "DONE detected. Oracle verification is now required.",
      variant: "info",
      duration: 5000,
    })
    return
  }

  loopState.clear()

  const title = state.ultrawork ? "ULTRAWORK LOOP COMPLETE!" : "Ralph Loop Complete!"
  const message = state.ultrawork
    ? `JUST ULW ULW! Task completed after ${state.iteration} iteration(s)`
    : `Task completed after ${state.iteration} iteration(s)`
  showToastBestEffort(ctx, { title, message, variant: "success", duration: 5000 })
}
