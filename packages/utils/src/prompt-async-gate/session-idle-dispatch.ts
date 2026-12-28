import { log } from "../logger"
import { isSessionActive, settleAfterSessionIdle } from "../session-idle-settle"
import { readPromptHistorySafety } from "./pending-tool-turn"
import { rememberRecentPromptDispatch } from "./recent-dispatches"
import { isRecord } from "../record-type-guard"
import {
  finishPromptReservation,
  getActiveReservation,
  reservedDispatchResult,
  setPromptReservation,
} from "./reservations"
import { getPromptGateMessagesFetchTimeoutMs, getPromptGateRevalidationTimeoutMs, withDispatchTimeout } from "./timing"
import type {
  InternalPromptDispatchResult,
  PromptAsyncReservation,
  PromptDispatchClient,
  PromptSessionName,
} from "./types"

export function promptNonAdmissionReason(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined
  switch (error.name) {
    case "SessionArchivedError": return "session-archived"
    case "ProtectedMessageHistoryError": return "protected-message-history"
    case "PromptAdmissionError":
      return isRecord(error.data) && error.data.possiblyAccepted === false ? "admission-rejected" : undefined
  }
  // The engine sends these 409s without a name. Each is raised before the prompt is written.
  if (error.code === "execution-home-elsewhere" || error.code === "ambiguous-session-authority") return error.code
  return error._tag === "OwnerSealed" ? "owner-sealed" : undefined
}

export async function dispatchAfterSessionIdle<TInput>(args: {
  readonly sessionName: PromptSessionName
  readonly client: PromptDispatchClient
  readonly sessionID: string
  readonly input: TInput
  readonly source: string
  readonly dedupeKey: string
  readonly settleMs: number
  readonly postDispatchHoldMs: number
  readonly semanticDedupeHoldMs: number
  readonly dispatchTimeoutMs: number
  readonly checkStatus: boolean
  readonly checkToolState: boolean
  readonly ignoreKnownToolBlocker?: boolean
  readonly shouldDispatch?: () => boolean | Promise<boolean>
  readonly admitTransport?: () => boolean
  readonly reserveDispatch?: () => Disposable
  readonly onDispatchStarted?: () => void
  readonly retryDispatchFailure?: (error: unknown) => boolean
  readonly dispatch: (input: TInput) => Promise<unknown>
}): Promise<InternalPromptDispatchResult> {
  const {
    sessionName,
    client,
    sessionID,
    input,
    source,
    dedupeKey,
    settleMs,
    postDispatchHoldMs,
    semanticDedupeHoldMs,
    dispatchTimeoutMs,
    checkStatus,
    checkToolState,
    ignoreKnownToolBlocker,
    shouldDispatch,
    admitTransport,
    reserveDispatch,
    onDispatchStarted,
    retryDispatchFailure,
    dispatch,
  } = args

  const existing = getActiveReservation(sessionID)
  if (existing) {
    log(`[prompt-async-gate] ${sessionName} skipped because session is reserved`, {
      sessionID,
      source,
      reservedBy: existing.source,
      reservedAgeMs: Date.now() - existing.reservedAt,
    })
    return reservedDispatchResult(existing)
  }

  const reservation: PromptAsyncReservation = {
    source,
    dedupeKey,
    reservedAt: Date.now(),
    token: Symbol(source),
  }
  setPromptReservation(sessionID, reservation)
  let dispatchAttempted = false
  let definiteNonAdmission = false
  let reservingDispatch = false

  try {
    const canReadStatus = checkStatus && typeof client.session?.status === "function"
    if (settleMs > 0) {
      await settleAfterSessionIdle(settleMs)
    }

    let sessionActive = false
    if (canReadStatus) {
      try {
        sessionActive = await withDispatchTimeout(
          isSessionActive(client, sessionID),
          Math.min(dispatchTimeoutMs, 5000),
          `[prompt-async-gate] ${sessionName} isSessionActive`,
        )
      } catch (error) {
        if (error instanceof Error) {
          sessionActive = false
        }

        sessionActive = false
      }
    }
    if (sessionActive) {
      log(`[prompt-async-gate] ${sessionName} skipped because session is active`, { sessionID, source })
      return { status: "active" }
    }

    if (checkToolState && typeof client.session?.messages === "function") {
      const safety = await readPromptHistorySafety({
        client,
        sessionID,
        input,
        sessionName,
        source,
        timeoutMs: Math.min(dispatchTimeoutMs, getPromptGateMessagesFetchTimeoutMs()),
      })
      if (safety !== "safe" && !(safety === "blocked" && ignoreKnownToolBlocker)) {
        log(`[prompt-async-gate] ${sessionName} held by final history check`, { sessionID, source, safety })
        if (safety === "blocked") return { status: "active" }
        return safety === "clipped" ? { status: "history-unknown", clipped: true } : { status: "history-unknown" }
      }
    }

    const dispatchDecision = shouldDispatch?.()
    const resolvedDispatchDecision =
      dispatchDecision !== undefined && typeof dispatchDecision !== "boolean"
        ? await withDispatchTimeout(
            dispatchDecision,
            Math.min(dispatchTimeoutMs, getPromptGateRevalidationTimeoutMs()),
            `[prompt-async-gate] ${sessionName} shouldDispatch`,
          )
        : dispatchDecision
    if (resolvedDispatchDecision === false || admitTransport?.() === false) {
      log(`[prompt-async-gate] ${sessionName} cancelled before dispatch`, { sessionID, source })
      return { status: "cancelled" }
    }

    log(`[prompt-async-gate] ${sessionName} dispatching`, { sessionID, source })
    reservingDispatch = true
    const hold = reserveDispatch?.()
    reservingDispatch = false
    dispatchAttempted = true
    let pending: Promise<unknown>
    try {
      pending = dispatch(input)
    } catch (error) {
      hold?.[Symbol.dispose]()
      throw error
    }
    if (hold !== undefined) {
      pending = pending.finally(() => hold[Symbol.dispose]())
    }
    try {
      onDispatchStarted?.()
    } catch (error) {
      // The transport was invoked, but the timeout race will not observe it.
      void pending.catch(() => undefined)
      throw error
    }
    const response = await withDispatchTimeout(
      pending,
      dispatchTimeoutMs,
      `[prompt-async-gate] ${sessionName} dispatch`,
    )
    if (isRecord(response) && promptNonAdmissionReason(response.error)) throw response.error
    rememberRecentPromptDispatch({
      sessionID,
      dedupeKey,
      source,
      holdMs: semanticDedupeHoldMs,
    })
    log(`[prompt-async-gate] ${sessionName} dispatched`, { sessionID, source })
    return { status: "dispatched", response }
  } catch (error) {
    definiteNonAdmission = promptNonAdmissionReason(error) !== undefined
    const queueRetryable = reservingDispatch ? false : dispatchAttempted && retryDispatchFailure?.(error) === true
    if (dispatchAttempted && !definiteNonAdmission) {
      rememberRecentPromptDispatch({
        sessionID,
        dedupeKey,
        source,
        holdMs: semanticDedupeHoldMs,
      })
    }
    const errorText = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    log(`[prompt-async-gate] ${sessionName} failed`, { sessionID, source, error: errorText })
    return {
      status: "failed",
      error,
      dispatchAttempted,
      ...(reservingDispatch || queueRetryable ? { queueRetryable } : {}),
    }
  } finally {
    finishPromptReservation(sessionID, reservation, dispatchAttempted && !definiteNonAdmission, postDispatchHoldMs)
  }
}
