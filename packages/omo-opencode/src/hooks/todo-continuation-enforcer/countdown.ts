import type { PluginInput } from "@opencode-ai/plugin"

import type { BackgroundManager } from "../../features/background-agent"
import { log } from "../../shared/logger"

import { COUNTDOWN_SECONDS, HOOK_NAME, TOAST_DURATION_MS } from "./constants"
import type { ResolvedMessageInfo, TransferCountdownOwnerWork } from "./types"
import type { SessionStateStore } from "./session-state"
import { injectContinuation } from "./continuation-injection"
import type { ContinuationPermit } from "../../features/run-continuation-state/host-authority"

async function showCountdownToast(ctx: PluginInput, seconds: number, incompleteCount: number): Promise<void> {
  await ctx.client.tui
    .showToast({
      body: {
        title: "Todo Continuation",
        message: `Resuming in ${seconds}s... (${incompleteCount} tasks remaining)`,
        variant: "warning" as const,
        duration: TOAST_DURATION_MS,
      },
    })
    .catch(() => {})
}

export function startCountdown(args: {
  ctx: PluginInput
  sessionID: string
  incompleteCount: number
  total: number
  resolvedInfo?: ResolvedMessageInfo
  backgroundManager?: BackgroundManager
  skipAgents: string[]
  extraInstructions?: string
  sessionStateStore: SessionStateStore
  isContinuationStopped?: (sessionID: string) => boolean
  continuationPermit?: ContinuationPermit
  onReminderRefused?: () => void
  transferOwnerWork?: TransferCountdownOwnerWork
}): void {
  const {
    ctx,
    sessionID,
    incompleteCount,
    resolvedInfo,
    backgroundManager,
    skipAgents,
    extraInstructions,
    sessionStateStore,
    isContinuationStopped,
    continuationPermit,
    onReminderRefused,
    transferOwnerWork,
  } = args

  const state = sessionStateStore.getState(sessionID)
  sessionStateStore.cancelCountdown(sessionID)

  const admission = transferOwnerWork?.()
  state.countdownOwnerWork = admission?.hold
  try {
    let secondsRemaining = COUNTDOWN_SECONDS
    state.countdownStartedAt = Date.now()

    state.countdownInterval = setInterval(() => {
      secondsRemaining--
      if (secondsRemaining > 0) {
        showCountdownToast(ctx, secondsRemaining, incompleteCount)
      }
    }, 1000)

    const timer = setTimeout(async () => {
      if (state.countdownTimer !== timer) return

      try {
        // Move the hold out of timer state before clearing it, so cleanup cannot release an active callback.
        using ownerWork = state.countdownOwnerWork
        state.countdownOwnerWork = undefined
        sessionStateStore.cancelCountdown(sessionID)
        await injectContinuation({
          ctx,
          sessionID,
          backgroundManager,
          skipAgents,
          extraInstructions,
          resolvedInfo,
          sessionStateStore,
          isContinuationStopped: admission
            ? (id) => sessionStateStore.getExistingState(id) !== state || isContinuationStopped?.(id) === true
            : isContinuationStopped,
          continuationPermit,
          onReminderRefused,
          reserveDispatch: admission?.reserveDispatch,
        })
      } catch (error) {
        log(`[${HOOK_NAME}] Countdown callback failed`, {
          sessionID,
          error: error instanceof Error ? error : String(error),
        })
      }
    }, COUNTDOWN_SECONDS * 1000)
    state.countdownTimer = timer
    showCountdownToast(ctx, secondsRemaining, incompleteCount)
  } catch (error) {
    sessionStateStore.cancelCountdown(sessionID)
    throw error
  }

  log(`[${HOOK_NAME}] Countdown started`, {
    sessionID,
    seconds: COUNTDOWN_SECONDS,
    incompleteCount,
  })
}
