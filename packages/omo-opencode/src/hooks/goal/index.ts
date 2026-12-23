import type { PluginInput } from "@opencode-ai/plugin"
import { createInternalAgentContinuationTextPart, log, normalizeSDKResponse } from "../../shared"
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
}

export type GoalHook = {
  readonly setGoal: (sessionID: string, objective: string) => Goal
  readonly getGoal: (sessionID: string) => Goal | null
  readonly pauseGoal: (sessionID: string) => Goal | null
  readonly resumeGoal: (sessionID: string) => Goal | null
  readonly clearGoal: (sessionID: string) => boolean
  readonly markComplete: (sessionID: string) => Goal | null
  readonly event: (input: { event: { type: string; properties?: unknown } }) => Promise<void>
}

const HOOK_NAME = "goal"
const CONTINUATION_SOURCE = `${HOOK_NAME}:idle-continuation`
/** The newest messages read to see whether the user stopped the last turn. */
const LAST_TURN_WINDOW = 20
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

export function createGoalHook(ctx: PluginInput, options: GoalHookOptions): GoalHook {
  const controller: GoalController = createGoalController({ projectDir: options.projectDir })
  const inFlightContinuations = new Set<string>()
  /** The newest answer each session had when its last goal prompt went out. */
  const promptedAfter = new Map<string, string | undefined>()
  const repeatChecks = new Map<string, ReturnType<typeof setTimeout>>()

  /**
   * The newest answer, and whether the user stopped it (ESC). A history that cannot be read counts as stopped: the goal
   * then waits for the user.
   */
  async function readLastTurn(sessionID: string): Promise<{ stopped: boolean; answerID?: string }> {
    try {
      const response = await ctx.client.session.messages({
        path: { id: sessionID },
        query: { directory: ctx.directory, limit: LAST_TURN_WINDOW },
      })
      if (typeof response === "object" && response !== null && "error" in response && response.error) {
        return { stopped: true }
      }
      const messages = normalizeSDKResponse(response, [] as Parameters<typeof isLastAssistantMessageAborted>[0], {
        preferResponseOnMissingData: true,
      })
      if (!Array.isArray(messages)) return { stopped: true }
      return {
        stopped: isLastAssistantMessageAborted(messages),
        answerID: messages.findLast((message) => message.info?.role === "assistant")?.info?.id,
      }
    } catch (error) {
      log(`[${HOOK_NAME}] Could not read the last turn, skipping the idle continuation`, {
        sessionID,
        error: String(error),
      })
      return { stopped: true }
    }
  }

  /**
   * A turn can end while its own prompt still counts as recent. The gate then drops the next one as a repeat, and no
   * other idle event follows, so the session is looked at again once the window is over.
   */
  function checkAfterRepeatWindow(sessionID: string): void {
    if (repeatChecks.has(sessionID)) return
    const timer = setTimeout(() => {
      repeatChecks.delete(sessionID)
      void handleSessionIdle(sessionID, { afterRepeat: true })
    }, GOAL_REPEAT_HOLD_MS)
    timer.unref?.()
    repeatChecks.set(sessionID, timer)
  }

  async function handleSessionIdle(sessionID: string, { afterRepeat = false } = {}): Promise<void> {
    const goal = controller.getGoal(sessionID)
    if (goal === null || goal.status !== "active") {
      return
    }
    if (inFlightContinuations.has(sessionID)) {
      return
    }
    inFlightContinuations.add(sessionID)
    try {
      const promptText = buildContinuationPrompt(goal)
      let answerID: string | undefined
      const promptResult = await dispatchInternalPrompt({
        mode: "async",
        client: ctx.client,
        sessionID,
        source: CONTINUATION_SOURCE,
        settleMs: 150,
        queueBehavior: "defer",
        // Continuation prompts share one dedupe key by default, so this one would swallow a todo continuation that
        // follows it, and be swallowed by it, while reporting it as queued.
        dedupeKey: `${HOOK_NAME}:${goal.id}`,
        semanticDedupeHoldMs: GOAL_REPEAT_HOLD_MS,
        // A stop by the user always stops: an active goal goes on with the user's next message. ESC publishes
        // session.idle before the engine saves the abort, so this reads after the gate's settle and its own history
        // check; a turn still unsaved at that check is unfinished and holds the prompt there.
        shouldDispatch: async () => {
          const last = await readLastTurn(sessionID)
          if (last.stopped) return false
          // Dropped as a repeat of a prompt that no turn has answered yet: it was one.
          if (afterRepeat && last.answerID === promptedAfter.get(sessionID)) return false
          answerID = last.answerID
          // The checks take a while, and the goal can be cleared, replaced or paused meanwhile.
          const current = controller.getGoal(sessionID)
          return current?.id === goal.id && current.status === "active"
        },
        onDispatchStarted: () => {
          promptedAfter.set(sessionID, answerID)
        },
        input: {
          path: { id: sessionID },
          body: {
            parts: [createInternalAgentContinuationTextPart(promptText)],
          },
        },
      })
      if (
        (promptResult.status === "queued" && promptResult.queuedBy === CONTINUATION_SOURCE) ||
        (promptResult.status === "reserved" && promptResult.reservedBy === CONTINUATION_SOURCE)
      ) {
        checkAfterRepeatWindow(sessionID)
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
    controller.clearGoal(sessionID)
    clearTimeout(repeatChecks.get(sessionID))
    repeatChecks.delete(sessionID)
    promptedAfter.delete(sessionID)
  }

  return {
    setGoal: controller.setGoal,
    getGoal: controller.getGoal,
    pauseGoal: controller.pauseGoal,
    resumeGoal: controller.resumeGoal,
    clearGoal: controller.clearGoal,
    markComplete: controller.markComplete,

    event: async (input) => {
      const { event } = input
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
