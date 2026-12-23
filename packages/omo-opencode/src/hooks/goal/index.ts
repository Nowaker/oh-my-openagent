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

  /** Whether the user stopped the last turn (ESC), or the history cannot be read: the goal then waits for them. */
  async function lastTurnStopped(sessionID: string): Promise<boolean> {
    try {
      const response = await ctx.client.session.messages({
        path: { id: sessionID },
        query: { directory: ctx.directory, limit: LAST_TURN_WINDOW },
      })
      if (typeof response === "object" && response !== null && "error" in response && response.error) return true
      const messages = normalizeSDKResponse(response, [] as Parameters<typeof isLastAssistantMessageAborted>[0], {
        preferResponseOnMissingData: true,
      })
      return !Array.isArray(messages) || isLastAssistantMessageAborted(messages)
    } catch (error) {
      log(`[${HOOK_NAME}] Could not read the last turn, skipping the idle continuation`, {
        sessionID,
        error: String(error),
      })
      return true
    }
  }

  function stillActive(sessionID: string): boolean {
    return controller.getGoal(sessionID)?.status === "active"
  }

  async function handleSessionIdle(sessionID: string): Promise<void> {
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
        shouldDispatch: async () =>
          stillActive(sessionID) && !(await lastTurnStopped(sessionID)) && stillActive(sessionID),
        input: {
          path: { id: sessionID },
          body: {
            parts: [createInternalAgentContinuationTextPart(promptText)],
          },
        },
      })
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
