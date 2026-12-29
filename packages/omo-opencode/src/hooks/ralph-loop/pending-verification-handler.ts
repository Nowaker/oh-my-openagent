import type { PluginInput } from "@opencode-ai/plugin"
import { log } from "../../shared/logger"
import { HOOK_NAME, ULTRAWORK_VERIFICATION_PROMISE } from "./constants"
import { extractTaskLink } from "../../features/tool-metadata-store"
import { stripInvisibleAgentCharacters } from "../../shared/agent-display-names"
import type { RalphLoopState } from "./types"
import { handleFailedVerification } from "./verification-failure-handler"
import { withTimeout } from "./with-timeout"
import type { IterationCommitExpectation } from "./types"
import { extractCompletedSdkToolOutput } from "./session-tool-output"

export const STUCK_VERIFICATION_TIMEOUT_MS = 30 * 60 * 1000

const verificationPromise = new RegExp(`<promise>\\s*${ULTRAWORK_VERIFICATION_PROMISE}\\s*</promise>`)

async function detectOracleVerificationFromParentSession(
  ctx: PluginInput,
  state: RalphLoopState & { session_id: string },
  directory: string,
  apiTimeoutMs: number,
): Promise<string | undefined> {
  const parentSessionID = state.session_id
  const startedAt = Math.max(Date.parse(state.started_at), state.verification_attempt_started_at ?? 0)
  if (!Number.isFinite(startedAt)) return undefined

  try {
    const response = await withTimeout(
      ctx.client.session.messages({
        path: { id: parentSessionID },
        query: { directory },
      }),
      apiTimeoutMs,
    )

    const messages = Array.isArray(response) ? response : response.data
    for (const message of (messages ?? []).slice(state.message_count_at_start ?? 0).reverse()) {
      if (message.info?.role !== "assistant") continue
      for (const part of message.parts ?? []) {
        if (part.type !== "tool" || (part.tool !== "task" && part.tool !== "background_output")) continue
        if (part.state.status !== "completed") continue
        const output = extractCompletedSdkToolOutput(part, state.started_at)
        if (!output || !verificationPromise.test(output)) continue
        const childID = extractTaskLink(part.state.metadata, "").sessionId ?? extractTaskLink(undefined, output).sessionId
        if (!childID) continue

        const request = { path: { id: childID }, query: { directory } }
        const child = (await withTimeout(ctx.client.session.get(request), apiTimeoutMs)).data
        if (child?.id !== childID || child.parentID !== parentSessionID ||
          !Number.isFinite(child.time?.created) || child.time.created <= startedAt) continue

        const childMessages = (await withTimeout(ctx.client.session.messages(request), apiTimeoutMs)).data
        if (childMessages?.some(({ info, parts }) => {
          if (info?.role !== "assistant" || info.sessionID !== childID || info.error) return false
          const agent = "agent" in info ? info.agent : info.mode
          if (typeof agent !== "string") return false
          const name = stripInvisibleAgentCharacters(agent).toLowerCase()
          return (name === "oracle" || name === "gate-verifier") &&
            parts.some((part) => part.type === "text" && verificationPromise.test(part.text))
        })) return childID
      }
    }

    return undefined
  } catch (error) {
    const errorText = error instanceof Error ? String(error) : String(error)
    log(`[${HOOK_NAME}] Failed to scan parent session for oracle verification evidence`, {
      parentSessionID,
      error: errorText,
    })
    return undefined
  }
}

type LoopStateController = {
  restartAfterFailedVerification: (sessionID: string, messageCountAtStart?: number) => RalphLoopState | null
  clearVerificationState: (sessionID: string, messageCountAtStart?: number) => RalphLoopState | null
  incrementIteration: (expected?: IterationCommitExpectation) => RalphLoopState | null
  clear: () => boolean
  setVerificationSessionID: (sessionID: string, verificationSessionID: string) => RalphLoopState | null
}

function showCompletionToastBestEffort(ctx: PluginInput, state: RalphLoopState): void {
  const { tui } = ctx.client
  if (!tui?.showToast) {
    return
  }

  const toastBody = {
    body: {
      title: "ULTRAWORK LOOP COMPLETE!",
      message: `JUST ULW ULW! Task completed after ${state.iteration} iteration(s)`,
      variant: "success" as const,
      duration: 5000,
    },
  }
  const logToastError = (error: unknown) => {
    log(`[${HOOK_NAME}] Failed to show ulw completion toast`, {
      error: String(error),
    })
  }

  try {
    void Promise.resolve(tui.showToast(toastBody)).catch(logToastError)
  } catch (error) {
    if (error instanceof Error) {
      logToastError(error)
      return
    }
    logToastError(error)
  }
}

export async function handlePendingVerification(
  ctx: PluginInput,
  input: {
    sessionID: string
    state: RalphLoopState
    verificationSessionID?: string
    matchesParentSession: boolean
    matchesVerificationSession: boolean
    loopState: LoopStateController
    directory: string
    apiTimeoutMs: number
  },
): Promise<void> {
  const {
    sessionID,
    state,
    verificationSessionID,
    matchesParentSession,
    matchesVerificationSession,
    loopState,
    directory,
    apiTimeoutMs,
  } = input

  if (matchesParentSession || (verificationSessionID && matchesVerificationSession)) {
    if (!verificationSessionID && state.session_id) {
      const recoveredVerificationSessionID = await detectOracleVerificationFromParentSession(
        ctx,
        { ...state, session_id: state.session_id },
        directory,
        apiTimeoutMs,
      )

      if (recoveredVerificationSessionID) {
        if (state.completion_promise === ULTRAWORK_VERIFICATION_PROMISE) {
          log(`[${HOOK_NAME}] Oracle verification evidence found in parent session, completing ultrawork loop`, {
            parentSessionID: state.session_id,
            recoveredVerificationSessionID,
          })
          loopState.clear()
          showCompletionToastBestEffort(ctx, state)
          return
        }

        const updatedState = loopState.setVerificationSessionID(state.session_id, recoveredVerificationSessionID)
        if (updatedState) {
          log(`[${HOOK_NAME}] Recovered missing verification session from parent evidence`, {
            parentSessionID: state.session_id,
            recoveredVerificationSessionID,
          })
          return
        }
      }
    }

    if (state.verification_attempt_id && !state.verification_session_id) {
      const startedAt = state.verification_attempt_started_at
      const attemptAgeMs = startedAt !== undefined ? Date.now() - startedAt : undefined
      const isStuck = attemptAgeMs !== undefined && attemptAgeMs > STUCK_VERIFICATION_TIMEOUT_MS

      if (isStuck) {
        log(`[${HOOK_NAME}] Stuck oracle dispatch detected, proceeding to failure handler`, {
          sessionID,
          verificationAttemptId: state.verification_attempt_id,
          attemptAgeMs,
          iteration: state.iteration,
        })
      } else {
        log(`[${HOOK_NAME}] Skipped verification failure: oracle dispatch in flight`, {
          sessionID,
          verificationAttemptId: state.verification_attempt_id,
          iteration: state.iteration,
        })
        return
      }
    }

    const restarted = await handleFailedVerification(ctx, {
      state,
      loopState,
      directory,
      apiTimeoutMs,
    })
    if (restarted) {
      return
    }
  }

  log(`[${HOOK_NAME}] Waiting for oracle verification`, {
    sessionID,
    verificationSessionID,
    iteration: state.iteration,
  })
}
