import type { PluginInput } from "@opencode-ai/plugin"
import {
  clearSessionAgent,
  handedBackSyncSessions,
  setSessionAgent,
  subagentSessions,
  syncSubagentSessions,
} from "../../features/claude-code-session-state"
import { dispatchInternalPrompt, isInternalPromptDispatchAccepted } from "../../hooks/shared/prompt-async-gate"
import type { EarlierMessages } from "../../features/background-agent/session-stopped-on-error"
import { getAgentToolRestrictions, isAmbiguousPostDispatchPromptFailure, log } from "../../shared"
import { normalizeAgentForPrompt, stripAgentListSortPrefix } from "../../shared/agent-display-names"
import {
  clearDelegatedChildSessionBootstrap,
  registerDelegatedChildSessionBootstrap,
} from "../../shared/delegated-child-session-bootstrap"
import { createInternalAgentTextPart } from "../../shared/internal-initiator-marker"
import type { FallbackEntry } from "../../shared/model-requirements"
import type { DelegatedModelConfig } from "../../shared/model-resolution-types"
import { createPromptOrigin, promptOriginDispatchOptions } from "../../shared/prompt-origin"
import { applySessionPromptParams } from "../../shared/session-prompt-params-helpers"
import { deleteSessionTools, setSessionTools } from "../../shared/session-tools-store"
import type { BackgroundManager } from "../../features/background-agent"
import { handOffSyncTask, startForegroundHandoffTimer } from "../delegate-task/sync-foreground-handoff"
import { SyncResumeStore } from "../delegate-task/sync-resume-store"
import { formatDuration } from "../delegate-task/time-formatter"
import { DEFAULT_CALL_OMO_AGENT_WAIT_MS, waitForCompletion } from "./completion-poller"
import { processMessages, readEarlierMessages, readSyncReply, type SyncReply } from "./message-processor"
import { createOrGetSession } from "./session-creator"
import type { CallOmoAgentArgs } from "./types"

type SessionWithPrompt = {
  prompt: (opts: { path: { id: string }; body: Record<string, unknown> }) => Promise<unknown>
}

function hasPrompt(
  session: PluginInput["client"]["session"],
): session is PluginInput["client"]["session"] & SessionWithPrompt {
  return "prompt" in session && typeof session.prompt === "function"
}

type ExecuteSyncDeps = {
  createOrGetSession: typeof createOrGetSession
  waitForCompletion: typeof waitForCompletion
  processMessages: typeof processMessages
  setSessionFallbackChain: (sessionID: string, fallbackChain: FallbackEntry[] | undefined) => void
  clearSessionFallbackChain: (sessionID: string) => void
  /** Hands a child still running after `ms` to this manager instead of waiting on (`background_task.foregroundHandoffMs`). */
  handoff?: { readonly manager: BackgroundManager; readonly ms: number | undefined }
  /** How long the call waits in total, from the moment it sends the prompt (`background_task.syncPollTimeoutMs`); 0 is no limit. */
  waitLimitMs?: number
}

type SpawnReservation = Pick<Awaited<ReturnType<BackgroundManager["reserveSubagentSpawn"]>>, "spawnContext" | "release">

const defaultDeps: ExecuteSyncDeps = {
  createOrGetSession,
  waitForCompletion,
  processMessages,
  setSessionFallbackChain: () => {},
  clearSessionFallbackChain: () => {},
}

const STOPPED_WAITING = Symbol("stopped-waiting")

/** Settles with the promise's value, or with STOPPED_WAITING once one of the signals aborts first. */
async function raceSignals<T>(
  promise: Promise<T>,
  signals: ReadonlyArray<AbortSignal | undefined>,
): Promise<T | typeof STOPPED_WAITING> {
  const active = signals.filter((signal) => signal !== undefined)
  if (active.some((signal) => signal.aborted)) return STOPPED_WAITING
  const stopped = Promise.withResolvers<typeof STOPPED_WAITING>()
  const stop = () => stopped.resolve(STOPPED_WAITING)
  for (const signal of active) signal.addEventListener("abort", stop, { once: true })
  try {
    return await Promise.race([promise, stopped.promise])
  } finally {
    for (const signal of active) signal.removeEventListener("abort", stop)
  }
}

function buildPromptGenerationParams(model: DelegatedModelConfig | undefined): Record<string, unknown> {
  if (!model) {
    return {}
  }

  const promptOptions: Record<string, unknown> = {
    ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
    ...(model.thinking ? { thinking: model.thinking } : {}),
  }

  return {
    ...(model.temperature !== undefined ? { temperature: model.temperature } : {}),
    ...(model.top_p !== undefined ? { topP: model.top_p } : {}),
    ...(model.maxTokens !== undefined ? { maxOutputTokens: model.maxTokens } : {}),
    ...(Object.keys(promptOptions).length > 0 ? { options: promptOptions } : {}),
  }
}

function buildSyncPromptTools(agent: string): Record<string, boolean> {
  return {
    ...getAgentToolRestrictions(agent),
    task: false,
    question: false,
  }
}

/**
 * A prompt refusal as text. OpenCode's named errors carry their reason in `data.message`; the engine sends some refusals
 * as plain objects that carry only a `code` or a `_tag`.
 */
function promptErrorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error !== "object" || error === null) return String(error)
  const fields = error as Record<string, unknown>
  const data = typeof fields.data === "object" && fields.data !== null ? (fields.data as Record<string, unknown>) : {}
  for (const value of [fields.message, data.message, fields.code, fields._tag, fields.name]) {
    if (typeof value === "string" && value.length > 0) return value
  }
  return JSON.stringify(error)
}

/** Keeps with the child that its model was picked, for whoever continues it. A call without the record works all the same. */
function recordPickedModel(record: Omit<Parameters<SyncResumeStore["write"]>[0], "version">): void {
  try {
    new SyncResumeStore().write({ version: 1, ...record })
  } catch (error) {
    log("[call_omo_agent] Could not record that a child runs on a picked model", { sessionID: record.sessionId, error: String(error) })
  }
}

export async function executeSync(
  args: CallOmoAgentArgs,
  toolContext: {
    sessionID: string
    messageID: string
    agent: string
    abort: AbortSignal
    metadata?: (input: { title?: string; metadata?: Record<string, unknown> }) => void | Promise<void>
  },
  ctx: PluginInput,
  deps: ExecuteSyncDeps = defaultDeps,
  fallbackChain?: FallbackEntry[],
  spawnReservation?: SpawnReservation,
  model?: DelegatedModelConfig,
  parentProviderID?: string,
): Promise<string> {
  let sessionID: string | undefined
  let createdSessionForExecution = false
  let appliedFallbackChain = false
  let handedOff = false
  /** This call's prompt was sent, so the child's turn is this call's to stop. */
  let prompted = false
  let handoffTimer: ReturnType<typeof startForegroundHandoffTimer> | undefined

  try {
    const session = await deps.createOrGetSession(args, toolContext, ctx, model)
    sessionID = session.sessionID
    createdSessionForExecution = session.isNew
    subagentSessions.add(sessionID)
    syncSubagentSessions.add(sessionID)
    handedBackSyncSessions.delete(sessionID)

    if (fallbackChain && fallbackChain.length > 0) {
      deps.setSessionFallbackChain(sessionID, fallbackChain)
      appliedFallbackChain = true
    }

    applySessionPromptParams(sessionID, model)

    await Promise.resolve(
      toolContext.metadata?.({
        title: args.description,
        metadata: { sessionId: sessionID },
      }),
    )

    log(`[call_omo_agent] Sending prompt to session ${sessionID}`)
    log(`[call_omo_agent] Prompt text:`, args.prompt.substring(0, 100))
    const normalizedSubagentType = stripAgentListSortPrefix(args.subagent_type)
    const promptAgent = normalizeAgentForPrompt(normalizedSubagentType) ?? normalizedSubagentType
    const promptTools = buildSyncPromptTools(normalizedSubagentType)
    setSessionAgent(sessionID, promptAgent)
    setSessionTools(sessionID, promptTools)
    if (model?.picked) recordPickedModel({ sessionId: sessionID, agent: promptAgent, model, tools: promptTools })
    registerDelegatedChildSessionBootstrap({
      sessionID,
      promptText: args.prompt,
      fallbackChain,
      tools: promptTools,
      parent: { sessionID: toolContext.sessionID, providerID: parentProviderID },
    })

    // The sync prompt blocks until the child's turn ends, so the handoff clock has to run while it is in flight.
    const startTime = new Date()
    handoffTimer = startForegroundHandoffTimer(deps.handoff?.ms)
    const handOff = async (activeSessionID: string): Promise<string> => {
      if (!deps.handoff) {
        throw new Error(
          `The child ${activeSessionID} did not finish in ${formatDuration(startTime)}, and there is no background manager to take it over.`,
        )
      }
      return await handOffSyncTask({
        manager: deps.handoff.manager,
        sessionID: activeSessionID,
        parentSessionID: toolContext.sessionID,
        parentAgent: toolContext.agent,
        args: { description: args.description },
        agentToUse: normalizedSubagentType,
        startTime,
        abort: toolContext.abort,
        ...(spawnReservation ? { rootSessionID: spawnReservation.spawnContext.rootSessionID } : {}),
        leaveRunning: () => {
          handedOff = true
        },
      })
    }
    const waitLimitMs = deps.waitLimitMs ?? DEFAULT_CALL_OMO_AGENT_WAIT_MS
    // The prompt can block for the child's whole turn, so the limit of the wait has to run while it is in flight, too.
    const dispatchLimit = startForegroundHandoffTimer(waitLimitMs)

    const earlier = session.isNew ? undefined : await readEarlierMessages(sessionID, ctx)
    let syncReply: SyncReply | undefined
    let stillPrompting = false
    let calledOff = false
    try {
      if (!hasPrompt(ctx.client.session)) {
        return `Error: Failed to send prompt: prompt is not available on this OpenCode client.\n\n<task_metadata>\nsession_id: ${sessionID}\n</task_metadata>`
      }

      const promptDispatch = dispatchInternalPrompt({
        mode: "sync",
        client: ctx.client,
        sessionID,
        source: "call-omo-agent:sync",
        settleMs: 0,
        ...promptOriginDispatchOptions(createPromptOrigin("subagent"), { oneTurnRoute: !session.isNew }),
        queueBehavior: "defer",
        // A child created for this call has no earlier turn whose open tool call the prompt could cut into.
        checkToolState: !session.isNew,
        // The gate reads status and history first. A call that has answered meanwhile must not have its prompt sent later.
        shouldDispatch: () => !calledOff && !toolContext.abort?.aborted,
        onDispatchStarted: () => {
          prompted = true
        },
        input: {
          path: { id: sessionID },
          body: {
            agent: promptAgent,
            tools: promptTools,
            // Marked as OMO's own words, which no person typed; a continuation carries the mark in its metadata.
            parts: [createInternalAgentTextPart(args.prompt)],
            ...(model ? { model: { providerID: model.providerID, modelID: model.modelID } } : {}),
            ...(model?.variant ? { variant: model.variant } : {}),
            ...buildPromptGenerationParams(model),
          },
        },
      })
      const dispatched = await raceSignals(promptDispatch, [toolContext.abort, handoffTimer.signal, dispatchLimit.signal])
      if (dispatched === STOPPED_WAITING) {
        calledOff = !prompted
        promptDispatch.catch((error: unknown) => {
          log("[call_omo_agent] Prompt of a child the call no longer waits for failed:", { sessionID, error: String(error) })
        })
        if (toolContext.abort?.aborted) {
          const what = prompted ? "Task aborted." : "Task aborted before its prompt was sent. The child did no work for it."
          return `${what}\n\n<task_metadata>\nsession_id: ${sessionID}\n</task_metadata>`
        }
        if (calledOff) {
          return `Error: The prompt was not sent: the state of session ${sessionID} could not be checked in ${formatDuration(startTime)}. Nothing was started; call again.\n\n<task_metadata>\nsession_id: ${sessionID}\n</task_metadata>`
        }
        stillPrompting = true
      } else {
        const promptMayHaveBeenAccepted =
          dispatched.status === "failed" && isAmbiguousPostDispatchPromptFailure(dispatched)
        if (dispatched.status === "failed") {
          if (promptMayHaveBeenAccepted) {
            log("[call_omo_agent] Prompt returned an ambiguous error after dispatch; waiting for completion", {
              sessionID,
              error: dispatched.error instanceof Error ? dispatched.error.message : String(dispatched.error),
            })
          } else {
            throw dispatched.error
          }
        }
        if (!promptMayHaveBeenAccepted && !isInternalPromptDispatchAccepted(dispatched)) {
          throw new Error(`prompt skipped by gate: ${dispatched.status}`)
        }
        if (dispatched.status === "dispatched") syncReply = readSyncReply(dispatched.response, sessionID)
      }
    } catch (error) {
      // A refused prompt started nothing here, so a turn the session has is somebody else's.
      prompted = false
      const errorMessage = promptErrorText(error)
      log(`[call_omo_agent] Prompt error:`, errorMessage)
      if (errorMessage.includes("agent.name") || errorMessage.includes("undefined")) {
        return `Error: Agent "${normalizedSubagentType}" not found. Make sure the agent is registered in your opencode.json or provided by a plugin.\n\n<task_metadata>\nsession_id: ${sessionID}\n</task_metadata>`
      }
      return `Error: Failed to send prompt: ${errorMessage}\n\n<task_metadata>\nsession_id: ${sessionID}\n</task_metadata>`
    } finally {
      dispatchLimit.cancel()
    }
    // At the end of the limit the wait below looks once more, so a child that ends in that moment returns its result.
    if (stillPrompting && handoffTimer.signal?.aborted) return await handOff(sessionID)

    const reused: [] | [EarlierMessages] = earlier ? [earlier] : []
    const remainingMs = waitLimitMs === 0 ? 0 : Math.max(1, waitLimitMs - (Date.now() - startTime.getTime()))
    const waited = await deps.waitForCompletion(sessionID, toolContext, ctx, remainingMs, handoffTimer.signal, syncReply, ...reused)
    if (waited === "handed-off") return await handOff(sessionID)

    const responseText = await deps.processMessages(
      sessionID,
      ctx,
      typeof waited === "object" ? waited.reply : undefined,
      earlier,
      waited === "stopped-mid-turn" ? "(No text output)" : undefined,
    )

    const stopped =
      waited === "stopped-mid-turn"
        ? `The child ${sessionID} stopped before its turn was finished, so this text may be incomplete.\n\n`
        : ""
    return stopped + responseText + "\n\n" + ["<task_metadata>", `session_id: ${sessionID}`, "</task_metadata>"].join("\n")
  } finally {
    spawnReservation?.release()
    handoffTimer?.cancel()
    // A child handed to the background keeps running; the background manager cleans up after it.
    if (!handedOff && sessionID && appliedFallbackChain) {
      deps.clearSessionFallbackChain(sessionID)
    }

    if (!handedOff && sessionID) {
      clearDelegatedChildSessionBootstrap(sessionID)
    }

    // A child created for the call is stopped below in any case.
    if (!handedOff && sessionID && !createdSessionForExecution && prompted && toolContext.abort?.aborted &&
      typeof ctx.client.session.abort === "function") {
      void ctx.client.session.abort({ path: { id: sessionID } }).catch((error: unknown) => {
        log(`[call_omo_agent] Failed to stop the child of an aborted call:`, { sessionID, error: String(error) })
      })
    }

    if (!handedOff && sessionID && createdSessionForExecution) {
      subagentSessions.delete(sessionID)
      syncSubagentSessions.delete(sessionID)
      deleteSessionTools(sessionID)
      clearSessionAgent(sessionID)
      handedBackSyncSessions.add(sessionID)

      // Prevent todo-continuation-enforcer from re-awakening a completed sync subagent.
      // When a sync subagent finishes, its session may still exist and have incomplete
      // todos; without an explicit abort, the continuation hook sees session.idle and
      // injects a continuation prompt, causing the subagent to resume after the parent
      // has already moved on. This creates a race where two agents work concurrently.
      // Aborting an already-idle session emits no error event (opencode re-publishes
      // session.idle), so handedBackSyncSessions is the signal the enforcer keys on;
      // the abort still cancels the child's opencode-side background jobs.
      if (typeof ctx.client.session.abort === "function") {
        void ctx.client.session.abort({ path: { id: sessionID } }).catch((error: unknown) => {
          log(`[call_omo_agent] Failed to abort completed sync session:`, error)
        })
      }
    }
  }
}
