import type { PluginInput } from "@opencode-ai/plugin"
import { endedEarly, isCompaction } from "../../features/background-agent/session-stopped-on-error"
import { createInternalAgentContinuationTextPart, isRecord, log, normalizeSDKResponse } from "../../shared"
import { resolveMessageEventSessionID, resolveSessionEventID } from "../../shared/event-session-id"
import { isRealUserTextPart } from "../../shared/internal-initiator-marker"
import { takeOwnFallbackAbort } from "../shared/own-fallback-abort"
import { dispatchInternalPrompt, isInternalPromptDispatchAccepted } from "../shared/prompt-async-gate"
import { isLastAssistantMessageAborted } from "../todo-continuation-enforcer/abort-detection"
import { createGoalController, type GoalController } from "./controller"
import { buildContinuationPrompt } from "./prompt"
import type { Goal } from "./types"

export type GoalHookOptions = {
  readonly projectDir: string
  readonly autoStart?: boolean
  readonly ultrawork?: boolean
  readonly getSessionExists?: (sessionID: string) => Promise<boolean>
  /** Runs `retry` after `delayMs` and returns its cancel; a timer by default. */
  readonly scheduleRetry?: (retry: () => Promise<void>, delayMs: number) => () => void
}

export type GoalHook = {
  readonly setGoal: (sessionID: string, objective: string) => Goal
  readonly getGoal: (sessionID: string) => Goal | null
  readonly pauseGoal: (sessionID: string) => Goal | null
  readonly resumeGoal: (sessionID: string) => Goal | null
  readonly clearGoal: (sessionID: string) => boolean
  readonly markComplete: (sessionID: string) => Goal | null
  readonly event: (input: { event: { type: string; properties?: unknown } }) => Promise<void>
  /** Cancels the waiting retries and sends nothing more, so a plugin reload leaves no old hook at work. */
  readonly dispose: () => void
}

const HOOK_NAME = "goal"
/** The errors session.error carries when the user stops a turn, as the todo enforcer reads them. */
const ABORT_ERROR_NAMES: ReadonlySet<unknown> = new Set(["MessageAbortedError", "AbortError"])
/** When to read again after a history read failed, as a stalled or locked database makes it do. */
const HISTORY_RETRY_DELAYS_MS = [1_000, 5_000, 15_000] as const
/** How many of the newest messages are read to see whether the user stopped the last turn: more when the first hold no turn. */
const LAST_TURN_WINDOWS = [20, 100] as const
/** How long the same goal prompt counts as a repeat, as for the todo and Atlas continuations. */
const GOAL_REPEAT_HOLD_MS = 5_000

function getSessionIDFromEvent(properties: unknown): string | undefined {
  if (typeof properties === "object" && properties !== null) {
    const maybe = (properties as { sessionID?: string }).sessionID
    if (typeof maybe === "string") return maybe
    const maybeId = (properties as { id?: string }).id
    if (typeof maybeId === "string") return maybeId
  }
  return undefined
}

/**
 * Whether a stored part shows that a person wrote its message. OMO's own prompts are marked or synthetic text, and a
 * compaction request has a part of its own.
 */
function isWrittenByUser(part: Record<string, unknown>): boolean {
  if (part.type === "file" || part.type === "agent" || part.type === "subtask") return true
  if (part.type !== "text" || typeof part.text !== "string" || part.ignored === true) return false
  return isRealUserTextPart({ type: "text", text: part.text, synthetic: part.synthetic === true })
}

export function createGoalHook(ctx: PluginInput, options: GoalHookOptions): GoalHook {
  const controller: GoalController = createGoalController({ projectDir: options.projectDir })
  const inFlightContinuations = new Set<string>()
  /**
   * When session.error last reported the user's stop, and the user messages stored since then. The stored turn can show
   * the stop later than the event, or not at all on a stalled database, so the goal waits until the user writes again.
   */
  const stops = new Map<string, { readonly at: number; readonly messageIDs: Set<string> }>()
  /** Sessions whose goal file was read for a stop an earlier process saved. */
  const restored = new Set<string>()

  function stopOf(sessionID: string) {
    if (!restored.has(sessionID)) {
      restored.add(sessionID)
      const at = controller.getGoal(sessionID)?.stoppedAt
      if (at !== undefined && !stops.has(sessionID)) stops.set(sessionID, { at, messageIDs: new Set() })
    }
    return stops.get(sessionID)
  }

  const scheduleRetry =
    options.scheduleRetry ??
    ((retry: () => Promise<void>, delayMs: number) => {
      const timer = setTimeout(() => void retry(), delayMs)
      timer.unref?.()
      return () => clearTimeout(timer)
    })
  const pendingRetries = new Map<string, () => void>()
  let disposed = false

  function cancelRetry(sessionID: string): void {
    pendingRetries.get(sessionID)?.()
    pendingRetries.delete(sessionID)
  }

  /** Reads the history again after a failed read, on a timer: the plugin waits for each hook to return. */
  function retryAfterUnreadableHistory(sessionID: string, attempt: number): void {
    if (disposed) return
    const delayMs = HISTORY_RETRY_DELAYS_MS[attempt]
    if (delayMs === undefined) {
      log(`[${HOOK_NAME}] The history stayed unreadable after ${attempt} retries; the goal waits for the next idle`, {
        sessionID,
      })
      return
    }
    cancelRetry(sessionID)
    const cancel = scheduleRetry(async () => {
      if (pendingRetries.get(sessionID) !== cancel) return
      pendingRetries.delete(sessionID)
      await handleSessionIdle(sessionID, attempt + 1).catch((error: unknown) => {
        log(`[${HOOK_NAME}] The idle continuation retry failed`, { sessionID, error: String(error) })
      })
    }, delayMs)
    pendingRetries.set(sessionID, cancel)
  }

  /** Whether the user stopped the last turn (ESC): the goal then waits for them. */
  async function lastTurnStopped(sessionID: string): Promise<boolean | "unreadable"> {
    try {
      for (const limit of LAST_TURN_WINDOWS) {
        const response = await ctx.client.session.messages({
          path: { id: sessionID },
          query: { directory: ctx.directory, limit },
        })
        if (typeof response === "object" && response !== null && "error" in response && response.error)
          return "unreadable"
        const messages = normalizeSDKResponse(response, [] as Parameters<typeof isLastAssistantMessageAborted>[0], {
          preferResponseOnMissingData: true,
        })
        if (!Array.isArray(messages)) return "unreadable"
        if (messages.length < limit || messages.some((message) => message.info?.role === "assistant" && !isCompaction(message)))
          return isLastAssistantMessageAborted(messages)
      }
      return false
    } catch (error) {
      log(`[${HOOK_NAME}] Could not read the last turn, skipping the idle continuation`, {
        sessionID,
        error: String(error),
      })
      return "unreadable"
    }
  }

  function stillActive(sessionID: string): boolean {
    return !disposed && controller.getGoal(sessionID)?.status === "active" && stopOf(sessionID) === undefined
  }

  function noteError(properties: unknown): void {
    const sessionID = resolveSessionEventID(properties)
    const error = isRecord(properties) && isRecord(properties.error) ? properties.error : undefined
    if (sessionID === undefined || !ABORT_ERROR_NAMES.has(error?.name)) return
    // OMO's own model fallback aborts through the API, as Portal's Stop does, so only its note tells the two apart. An
    // abort that names the terminal is the user's, whatever was noted.
    const byUser = endedEarly({ error }) !== undefined
    if (!byUser && takeOwnFallbackAbort(sessionID)) return
    const at = Date.now()
    stops.set(sessionID, { at, messageIDs: new Set() })
    // Only an abort known to be the user's outlives this process: a forced restart aborts too, and then goes on.
    if (byUser) controller.saveStop(sessionID, at)
  }

  /**
   * Remembers a user message stored after the stop, unless it is a noReply note. message.updated has no parts, so it does
   * not tell the user's message from an OMO prompt; the message's own message.part.updated events, which follow, do.
   */
  function noteUserMessage(properties: unknown): void {
    const sessionID = resolveMessageEventSessionID(properties)
    const stop = sessionID === undefined ? undefined : stopOf(sessionID)
    if (stop === undefined || !isRecord(properties) || !isRecord(properties.info)) return
    const { info } = properties
    const created = isRecord(info.time) ? info.time.created : undefined
    if (info.role !== "user" || info.noReply === true || typeof info.id !== "string") return
    if (typeof created === "number" && created >= stop.at) stop.messageIDs.add(info.id)
  }

  /** A message the user wrote after the stop lets the goal go on. */
  function notePart(properties: unknown): void {
    const sessionID = resolveMessageEventSessionID(properties)
    const stop = sessionID === undefined ? undefined : stopOf(sessionID)
    if (sessionID === undefined || stop === undefined || !isRecord(properties) || !isRecord(properties.part)) return
    const { part } = properties
    if (typeof part.messageID !== "string" || !stop.messageIDs.has(part.messageID)) return
    if (!isWrittenByUser(part)) return
    stops.delete(sessionID)
    if (controller.getGoal(sessionID)?.stoppedAt !== undefined) controller.saveStop(sessionID, null)
  }

  /** `attempt` counts the retries after an unreadable history; a new session.idle starts over. */
  async function handleSessionIdle(sessionID: string, attempt = 0): Promise<void> {
    if (attempt === 0) cancelRetry(sessionID)
    const goal = controller.getGoal(sessionID)
    if (goal === null || !stillActive(sessionID)) {
      return
    }
    if (inFlightContinuations.has(sessionID)) {
      return
    }
    inFlightContinuations.add(sessionID)
    let lastTurnUnreadable = false
    try {
      const promptText = buildContinuationPrompt(goal)
      const promptResult = await dispatchInternalPrompt({
        mode: "async",
        client: ctx.client,
        sessionID,
        source: `${HOOK_NAME}:idle-continuation`,
        settleMs: 150,
        queueBehavior: "defer",
        // Continuation prompts share one dedupe key by default, so this one would swallow a todo continuation that
        // follows it, and be swallowed by it, while reporting it as queued.
        dedupeKey: `${HOOK_NAME}:${goal.id}`,
        semanticDedupeHoldMs: GOAL_REPEAT_HOLD_MS,
        // A stop by the user always stops: an active goal goes on with the user's next message. ESC publishes
        // session.idle before the engine saves the abort, so this reads after the gate's settle and its own history
        // check; a turn still unsaved at that check is unfinished and holds the prompt there.
        // The goal is read again here: the user may pause or clear it while the gate waits.
        shouldDispatch: async () => {
          if (!stillActive(sessionID)) return false
          const stopped = await lastTurnStopped(sessionID)
          if (stopped === "unreadable") lastTurnUnreadable = true
          return stopped === false && stillActive(sessionID)
        },
        input: {
          path: { id: sessionID },
          body: {
            parts: [createInternalAgentContinuationTextPart(promptText)],
          },
        },
      })
      // Nothing was sent when a history read failed, including the gate's timing out, so reading again is safe.
      if (
        lastTurnUnreadable ||
        promptResult.status === "history-unknown" ||
        (promptResult.status === "failed" && !promptResult.dispatchAttempted)
      ) {
        retryAfterUnreadableHistory(sessionID, attempt)
      }
      if (promptResult.status === "failed" && !isInternalPromptDispatchAccepted(promptResult)) {
        // Log only; the dispatch may still have been accepted by another route.
        // eslint-disable-next-line no-console
        console.warn(`[${HOOK_NAME}] Idle continuation dispatch failed`, promptResult.error)
      }
    } finally {
      inFlightContinuations.delete(sessionID)
    }
  }

  async function handleSessionDeleted(sessionID: string): Promise<void> {
    stops.delete(sessionID)
    restored.delete(sessionID)
    cancelRetry(sessionID)
    controller.clearGoal(sessionID)
  }

  return {
    setGoal: controller.setGoal,
    getGoal: controller.getGoal,
    pauseGoal: controller.pauseGoal,
    resumeGoal: controller.resumeGoal,
    clearGoal: controller.clearGoal,
    markComplete: controller.markComplete,

    dispose: () => {
      disposed = true
      for (const sessionID of [...pendingRetries.keys()]) cancelRetry(sessionID)
    },

    event: async (input) => {
      const { event } = input
      if (event.type === "session.error") return noteError(event.properties)
      if (event.type === "message.updated") return noteUserMessage(event.properties)
      if (event.type === "message.part.updated") return notePart(event.properties)
      const sessionID = getSessionIDFromEvent(event.properties)
      if (sessionID === undefined) {
        return
      }
      switch (event.type) {
        case "session.idle":
          await handleSessionIdle(sessionID)
          break
        case "session.deleted":
          await handleSessionDeleted(sessionID)
          break
        default:
          break
      }
    },
  }
}
