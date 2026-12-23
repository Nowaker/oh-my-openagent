import type { PluginInput } from "@opencode-ai/plugin"
import { log } from "../../shared"
import { normalizeSDKResponse } from "../../shared"
import { pausedAtTimeout, readHoldingPause, startChildWaitClock } from "../../features/background-agent/child-pause"
import {
  CHILD_HISTORY_WINDOW,
  type EarlierMessages,
  idleProgress,
  messagesOfRun,
  UNFINISHED_STEP_IDLE_MS,
} from "../../features/background-agent/session-stopped-on-error"
import type { SyncReply } from "./message-processor"

/** How long a foreground call_omo_agent waits in total when `background_task.syncPollTimeoutMs` is unset. */
export const DEFAULT_CALL_OMO_AGENT_WAIT_MS = 5 * 60 * 1000

export async function waitForCompletion(
  sessionID: string,
  toolContext: {
    sessionID: string
    messageID: string
    agent: string
    abort: AbortSignal
    metadata?: (input: { title?: string; metadata?: Record<string, unknown> }) => void
  },
  ctx: PluginInput,
  timeoutMs: number = DEFAULT_CALL_OMO_AGENT_WAIT_MS,
  /** Aborts when the child is to be handed to the background: the wait returns "handed-off" and leaves it running. */
  handoffSignal?: AbortSignal,
  syncReply?: SyncReply,
  /** What a child used again held before this call's prompt: its earlier answers are not this call's. */
  earlier?: EarlierMessages,
): Promise<"completed" | "stopped-mid-turn" | "handed-off" | { readonly reply: SyncReply }> {
  log(`[call_omo_agent] Polling for completion...`)

  const POLL_INTERVAL_MS = 500
  const MAX_POLL_TIME_MS = timeoutMs === 0 ? Number.POSITIVE_INFINITY : timeoutMs
  const PROMPT_ACCEPTANCE_TIMEOUT_MS = 30 * 1000
  const clock = startChildWaitClock()
  let lastMark: string | undefined
  let markSince = 0
  let stablePolls = 0
  /** The child is idle on the same unfinished turn as a poll ago. */
  let stuck = false
  const STABILITY_REQUIRED = 3
  let sawActiveStatus = false

  while (clock.elapsedMs() < MAX_POLL_TIME_MS) {
    if (toolContext.abort?.aborted) {
      log(`[call_omo_agent] Aborted by user`)
      throw new Error("Task aborted.")
    }
    if (handoffSignal?.aborted) {
      log(`[call_omo_agent] Handing the child to the background`)
      return "handed-off"
    }

    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))

    const statusResult = await ctx.client.session.status()
    const allStatuses = normalizeSDKResponse(statusResult, {} as Record<string, { type: string }>)
    const sessionStatus = allStatuses[sessionID]

    // A paused child is not done, though its status says idle: it goes on when the pause ends.
    const pause = readHoldingPause(sessionStatus, toolContext.sessionID)
    clock.observe(pause)
    if (sessionStatus && (sessionStatus.type !== "idle" || pause !== undefined)) {
      sawActiveStatus = true
      stuck = false
      stablePolls = 0
      lastMark = undefined
      continue
    }

    const messagesCheck = await ctx.client.session.messages({ path: { id: sessionID }, query: { limit: CHILD_HISTORY_WINDOW } })
    if (messagesCheck.error) {
      if (syncReply) {
        log(`[call_omo_agent] History read failed; using the completed sync prompt reply`, { sessionID })
        return { reply: syncReply }
      }
      throw new Error(`Failed to read OpenCode history for session ${sessionID}.`, { cause: messagesCheck.error })
    }
    const newest = normalizeSDKResponse(messagesCheck, [] as Parameters<typeof idleProgress>[0], {
      preferResponseOnMissingData: true,
    })
    const msgs = earlier ? messagesOfRun(newest, earlier) : newest

    if (msgs.length === 0) {
      stuck = false
      stablePolls = 0
      lastMark = undefined
      if (!sawActiveStatus && clock.elapsedMs() >= PROMPT_ACCEPTANCE_TIMEOUT_MS) {
        throw new Error(`Prompt was not durably accepted by OpenCode for session ${sessionID}.`)
      }
      continue
    }

    // The newest messages, not their count, show progress: a limited read stops counting at its limit.
    const progress = idleProgress(msgs)
    stuck = progress.unfinished && progress.mark === lastMark
    if (progress.mark !== lastMark) {
      stablePolls = 0
      lastMark = progress.mark
      markSince = Date.now()
    } else if (!progress.unfinished) {
      stablePolls++
      if (stablePolls >= STABILITY_REQUIRED) {
        if (progress.ended) {
          log(`[call_omo_agent] The child's turn was ended early; its text may be incomplete`, { sessionID, ended: progress.ended })
          return "stopped-mid-turn"
        }
        log(`[call_omo_agent] Session complete, ${msgs.length} newest messages read`)
        break
      }
    } else if (Date.now() - markSince >= UNFINISHED_STEP_IDLE_MS) {
      log(`[call_omo_agent] The child stayed idle on an unfinished turn; its text may be incomplete`, { sessionID })
      return "stopped-mid-turn"
    }
  }

  if (clock.elapsedMs() >= MAX_POLL_TIME_MS) {
    // A limit as short as the bound ends the wait first; what the child had written is still worth returning.
    if (stuck) {
      log(`[call_omo_agent] Time ran out on a child idle on an unfinished turn; its text may be incomplete`, { sessionID })
      return "stopped-mid-turn"
    }
    log(`[call_omo_agent] Timeout reached`)
    throw new Error(
      `Agent task timed out after ${Math.round(MAX_POLL_TIME_MS / 60000)} minutes (background_task.syncPollTimeoutMs). Session ID: ${sessionID}.${pausedAtTimeout(sessionID, clock.pause())}`,
    )
  }
  return "completed"
}
