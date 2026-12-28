import type { PluginInput } from "@opencode-ai/plugin"
import { log } from "../../shared"
import { normalizeSDKResponse } from "../../shared"
import { readHoldingPause, startChildWaitClock } from "../../features/background-agent/child-pause"
import {
  CHILD_HISTORY_WINDOW,
  type EarlierMessages,
  idleProgress,
  messagesOfRun,
  UNFINISHED_STEP_IDLE_MS,
} from "../../features/background-agent/session-stopped-on-error"
import { answerInTime } from "../delegate-task/answer-in-time"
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
  /** Aborts when the child is to be handed to the background: the wait returns "handed-off" and leaves it running, as it does after `timeoutMs`. */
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
  /** How the turn stood that the last poll found over, for a child that ends just as the wait does. */
  let over: "completed" | "stopped-mid-turn" | undefined
  const STABILITY_REQUIRED = 3
  let sawActiveStatus = false

  while (true) {
    if (toolContext.abort?.aborted) {
      log(`[call_omo_agent] Aborted by user`)
      throw new Error("Task aborted.")
    }
    if (handoffSignal?.aborted || clock.elapsedMs() >= MAX_POLL_TIME_MS) {
      if (over) return over
      log(`[call_omo_agent] Handing the child to the background`, { sessionID })
      return "handed-off"
    }

    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))

    // A read without an answer says nothing about the child, and must not keep the wait beyond its limit.
    const unread = () => {
      over = undefined
      stablePolls = 0
      lastMark = undefined
    }
    const statusResult = await answerInTime(ctx.client.session.status())
    if (statusResult === undefined) {
      unread()
      continue
    }
    const allStatuses = normalizeSDKResponse(statusResult, {} as Record<string, { type: string }>)
    const sessionStatus = allStatuses[sessionID]

    // A paused child is not done, though its status says idle: it goes on when the pause ends.
    const pause = readHoldingPause(sessionStatus, toolContext.sessionID)
    clock.observe(pause)
    if (sessionStatus && (sessionStatus.type !== "idle" || pause !== undefined)) {
      sawActiveStatus = true
      over = undefined
      stablePolls = 0
      lastMark = undefined
      continue
    }

    const messagesCheck = await answerInTime(
      ctx.client.session.messages({ path: { id: sessionID }, query: { limit: CHILD_HISTORY_WINDOW } }),
    )
    if (messagesCheck === undefined) {
      unread()
      continue
    }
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
      over = undefined
      stablePolls = 0
      lastMark = undefined
      if (!sawActiveStatus && clock.elapsedMs() >= PROMPT_ACCEPTANCE_TIMEOUT_MS) {
        throw new Error(`Prompt was not durably accepted by OpenCode for session ${sessionID}.`)
      }
      continue
    }

    // The newest messages, not their count, show progress: a limited read stops counting at its limit.
    const progress = idleProgress(msgs)
    over = progress.unfinished ? undefined : progress.ended ? "stopped-mid-turn" : "completed"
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
        return "completed"
      }
    } else if (Date.now() - markSince >= UNFINISHED_STEP_IDLE_MS) {
      log(`[call_omo_agent] The child stayed idle on an unfinished turn; its text may be incomplete`, { sessionID })
      return "stopped-mid-turn"
    }
  }
}
