import { OwnerWorkAdmissionError, type ReserveOwnerWork } from "../../features/running-jobs/owner-idle"
import type { AutoCompactState, ParsedTokenLimitError, RetryState, TruncateState } from "./types"
import { clearAllSessionTimeouts, clearSessionTimeout } from "./session-timeout-map"

export function tryReserveRecoveryWork(reserve: ReserveOwnerWork): Disposable | undefined {
  try {
    return reserve()
  } catch (error) {
    if (error instanceof OwnerWorkAdmissionError) return undefined
    throw error
  }
}

export function recordPendingRecovery(
  state: AutoCompactState,
  sessionID: string,
  error: ParsedTokenLimitError,
): boolean {
  const owner = state.ownerWork
  if (owner && !owner.pending.has(sessionID)) {
    // A later idle event can consume this even when no timer is armed.
    const hold = tryReserveRecoveryWork(owner.reserve)
    if (!hold) return false
    owner.pending.set(sessionID, hold)
  }
  state.pendingCompact.add(sessionID)
  state.errorDataBySession.set(sessionID, error)
  return true
}

export function currentRecoveryGuard(state: AutoCompactState, sessionID: string): () => boolean {
  const pending = state.ownerWork?.pending
  if (!pending) return () => true
  const hold = pending.get(sessionID)
  return () => hold !== undefined && pending.get(sessionID) === hold
}

export function getOrCreateRetryState(autoCompactState: AutoCompactState, sessionID: string): RetryState {
  let state = autoCompactState.retryStateBySession.get(sessionID)
  if (!state) {
    state = { attempt: 0, lastAttemptTime: 0, firstAttemptTime: 0 }
    autoCompactState.retryStateBySession.set(sessionID, state)
  }
  return state
}

export function getOrCreateTruncateState(autoCompactState: AutoCompactState, sessionID: string): TruncateState {
  let state = autoCompactState.truncateStateBySession.get(sessionID)
  if (!state) {
    state = { truncateAttempt: 0 }
    autoCompactState.truncateStateBySession.set(sessionID, state)
  }
  return state
}

export function clearSessionState(autoCompactState: AutoCompactState, sessionID: string): void {
  const owner = autoCompactState.ownerWork
  using pending = owner?.pending.get(sessionID)
  if (owner) {
    owner.pending.delete(sessionID)
    clearSessionTimeout(autoCompactState.compactionTimerBySession, sessionID)
    clearSessionTimeout(owner.followUpTimers, sessionID)
  }
  clearRetryTimer(autoCompactState, sessionID)
  autoCompactState.pendingCompact.delete(sessionID)
  autoCompactState.errorDataBySession.delete(sessionID)
  autoCompactState.retryStateBySession.delete(sessionID)
  autoCompactState.truncateStateBySession.delete(sessionID)
  autoCompactState.emptyContentAttemptBySession.delete(sessionID)
  autoCompactState.compactionInProgress.delete(sessionID)
}

export function clearAllSessionState(autoCompactState: AutoCompactState): void {
  clearAllSessionTimeouts(autoCompactState.compactionTimerBySession)
  clearAllSessionTimeouts(autoCompactState.retryTimerBySession)
  const owner = autoCompactState.ownerWork
  if (owner) clearAllSessionTimeouts(owner.followUpTimers)
  autoCompactState.pendingCompact.clear()
  autoCompactState.errorDataBySession.clear()
  autoCompactState.retryStateBySession.clear()
  autoCompactState.truncateStateBySession.clear()
  autoCompactState.emptyContentAttemptBySession.clear()
  autoCompactState.compactionInProgress.clear()
  if (owner) {
    for (const [sessionID, hold] of owner.pending) {
      owner.pending.delete(sessionID)
      hold[Symbol.dispose]()
    }
  }
}

export function clearRetryTimer(autoCompactState: AutoCompactState, sessionID: string): void {
  clearSessionTimeout(autoCompactState.retryTimerBySession, sessionID)
}

export function getEmptyContentAttempt(autoCompactState: AutoCompactState, sessionID: string): number {
  return autoCompactState.emptyContentAttemptBySession.get(sessionID) ?? 0
}

export function incrementEmptyContentAttempt(autoCompactState: AutoCompactState, sessionID: string): number {
  const attempt = getEmptyContentAttempt(autoCompactState, sessionID)
  autoCompactState.emptyContentAttemptBySession.set(sessionID, attempt + 1)
  return attempt
}
