import type { PluginInput } from "@opencode-ai/plugin"
import type { ToolContext } from "@opencode-ai/plugin/tool"
import { isAmbiguousPromptDispatchFailure, log, promptSyncWithModelSuggestionRetry } from "../../shared"
import { createInternalAgentTextPart } from "../../shared/internal-initiator-marker"
import { createPromptOrigin } from "../../shared/prompt-origin"
import { extractLatestAssistantText, latestAnswerError, latestAnswerModel } from "./assistant-message-extractor"
import { MULTIMODAL_LOOKER_AGENT } from "./constants"
import { READ_ENABLED, buildLookAtPrompt } from "./look-at-prompt"
import type { LookAtFilePart, LookAtInputPart } from "./look-at-input-preparer"
import { resolveMultimodalLookerAgentMetadata } from "./multimodal-agent-metadata"
import { waitForLookAtSessionResult } from "./session-poller"
import { abortWithTimeout } from "../../features/background-agent/abort-with-timeout"
import { isSameModel } from "../../shared/answer-model"
import type { NamedLooker } from "./look-at-models"
import type { PinnedModel } from "../../shared/provider-model-pin"
import { ProviderPinRegistry } from "../../shared/provider-pin-registry"
import { placeLaunch } from "../../shared/launch-placement"
import { plainProvider, withNote } from "../../shared/provider-inheritance"
import { resolveParentContext } from "../delegate-task/parent-context-resolver"

interface RunLookAtSessionInput {
  ctx: PluginInput
  toolContext: ToolContext
  goal: string
  inputParts: LookAtInputPart[]
  /** The model the call or a setting named, used instead of the registered or dynamic model. */
  named?: NamedLooker
  /** The model a person picked for multimodal-looker, used the same way. */
  pickedModel?: PinnedModel
  /** When the call came; the time limit counts from then. */
  startedAt: number
  timeoutMs: number
}

export async function runLookAtSession(input: RunLookAtSessionInput): Promise<string> {
  const { ctx, goal, inputParts, named, startedAt, timeoutMs } = input
  const deadline = startedAt + timeoutMs
  const opened = await byDeadline(openLookAtSession(input), deadline)
  // Also when everything was ready just in time: nothing is sent once the time is up.
  if (opened === undefined || Date.now() >= deadline) throw new Error(`${timedOut(timeoutMs)} before the model was asked`)
  if ("error" in opened) return opened.error
  const { sessionID, agentModel, agentVariant, note } = opened
  const fileParts = inputParts.filter((part): part is LookAtFilePart => part.type === "file")
  const prompt = buildLookAtPrompt(goal, fileParts)
  const dispatch = { ctx, sessionID, prompt, fileCount: fileParts.length, inputParts, agentModel, agentVariant, deadline, timeoutMs, keepModel: named?.listed }
  if (named) ProviderPinRegistry.register(sessionID, named.provider)
  try {
    const { text, answeredBy } = await collectLookAtResult(dispatch)
    return withNote(withNote(text, note), named?.listed && agentModel && otherModelNote(agentModel, answeredBy))
  } finally {
    ProviderPinRegistry.remove(sessionID)
  }
}

const timedOut = (timeoutMs: number): string => `timed out after ${timeoutMs / 1000} seconds (look_at.timeout_seconds)`

/** What `work` brings until `deadline`, or undefined; what comes later is dropped. */
async function byDeadline<T>(work: Promise<T>, deadline: number): Promise<T | undefined> {
  const late = Promise.withResolvers<undefined>()
  const timer = setTimeout(() => late.resolve(undefined), Math.max(0, deadline - Date.now()))
  try {
    return await Promise.race([work, late.promise])
  } finally {
    clearTimeout(timer)
  }
}

type OpenedSession = {
  readonly sessionID: string
  readonly agentModel: { providerID: string; modelID: string } | undefined
  readonly agentVariant: string | undefined
  readonly note?: string
}

/** Finds the model and creates the child session it is asked in. */
async function openLookAtSession(input: RunLookAtSessionInput): Promise<OpenedSession | { readonly error: string }> {
  const { ctx, toolContext, goal, named } = input
  const model = named?.model ?? input.pickedModel
  const { agentModel: chosenModel, agentVariant } = model
    ? {
        agentModel: { providerID: model.providerID, modelID: model.modelID, ...(named ? {} : { picked: true as const }) },
        agentVariant: model.variant,
      }
    : await resolveMultimodalLookerAgentMetadata(ctx)
  const { model: agentModel, note } = named?.placed ? { model: chosenModel, note: named.note } : await inheritParentProvider(ctx, toolContext, chosenModel)

  log(`[look_at] Creating session with parent: ${toolContext.sessionID}`)
  const parentSession = await ctx.client.session
    .get({
      path: { id: toolContext.sessionID },
    })
    .catch(() => null)
  const parentDirectory = parentSession?.data?.directory ?? ctx.directory

  const createResult = await ctx.client.session.create({
    body: {
      parentID: toolContext.sessionID,
      title: `look_at: ${goal.substring(0, 50)}`,
    },
    query: { directory: parentDirectory },
  })

  if (createResult.error) {
    log("[look_at] Session create error:", createResult.error)
    const errorString = String(createResult.error)
    if (errorString.toLowerCase().includes("unauthorized")) {
      return { error: `Error: Failed to create session (Unauthorized). This may be due to:
1. OAuth token restrictions (e.g., Claude Code credentials are restricted to Claude Code only)
2. Provider authentication issues
3. Session permission inheritance problems

Try using a different provider or API key authentication.

Original error: ${createResult.error}` }
    }

    return { error: `Error: Failed to create session: ${createResult.error}` }
  }

  const sessionID = createResult.data.id
  log(`[look_at] Created session: ${sessionID}`)
  return { sessionID, agentModel, agentVariant, note }
}

function otherModelNote(asked: { providerID: string; modelID: string }, answeredBy: string | undefined): string | undefined {
  const name = `${asked.providerID}/${asked.modelID}`
  return answeredBy && !isSameModel(name, answeredBy) ? `This answer is from ${answeredBy}, although ${name} was asked.` : undefined
}

export async function placeLooker(
  ctx: PluginInput,
  toolContext: ToolContext,
  { model, placed: isPlaced, note, followedFrom }: NamedLooker,
): Promise<{ readonly model: PinnedModel; readonly note?: string; readonly followedFrom?: string }> {
  if (isPlaced) return { model, note, followedFrom }
  const placed = await inheritParentProvider(ctx, toolContext, model)
  return { model: placed.model ?? model, note: placed.note, followedFrom: placed.followedFrom }
}

/** The looker follows its parent's provider and tier like every other child, also in staying on a picked model (`../../shared/provider-inheritance`). */
async function inheritParentProvider<T extends { readonly providerID: string; readonly modelID: string; readonly picked?: true }>(
  ctx: PluginInput,
  toolContext: ToolContext,
  model: T | undefined,
): Promise<{ readonly model: T | undefined; readonly note?: string; readonly followedFrom?: string }> {
  if (!model || plainProvider(model.providerID) !== model.providerID) return { model }
  const { model: parent } = await resolveParentContext(toolContext, ctx.client)
  return placeLaunch({ client: ctx.client, parent, model, sessionID: toolContext.sessionID, agent: MULTIMODAL_LOOKER_AGENT })
}

type LookAtDispatch = {
  readonly ctx: PluginInput
  readonly sessionID: string
  readonly prompt: string
  readonly fileCount: number
  readonly inputParts: LookAtInputPart[]
  readonly agentModel: { providerID: string; modelID: string } | undefined
  readonly agentVariant: string | undefined
  readonly deadline: number
  readonly timeoutMs: number
  /** The call named this model, so none that the engine suggests instead is tried. */
  readonly keepModel: true | undefined
}

type LookAtAnswer = { readonly text: string; readonly answeredBy?: string }

/** After the prompt ran into the time limit its answer may just have been stored. */
const LAST_LOOK_MS = 1_000

async function collectLookAtResult(dispatch: LookAtDispatch): Promise<LookAtAnswer> {
  const { ctx, sessionID, prompt, fileCount, inputParts, agentModel, agentVariant, deadline, timeoutMs, keepModel } = dispatch

  log(`[look_at] Sending prompt with ${fileCount} file(s) to session ${sessionID}`)
  let shouldWaitForStatus = true
  let failure: string | undefined
  try {
    await promptSyncWithModelSuggestionRetry(
      ctx.client,
      {
        path: { id: sessionID },
        body: {
          agent: MULTIMODAL_LOOKER_AGENT,
          tools: {
            task: false,
            call_omo_agent: false,
            look_at: false,
            read: READ_ENABLED,
          },
          parts: [
            createInternalAgentTextPart(prompt),
            // A text file is sent as text, and its words are not a person's request either.
            ...inputParts.map((part) => (part.type === "text" ? createInternalAgentTextPart(part.text) : part)),
          ],
          ...(agentModel ? { model: { providerID: agentModel.providerID, modelID: agentModel.modelID } } : {}),
          ...(agentVariant ? { variant: agentVariant } : {}),
        },
      },
      {
        promptOrigin: createPromptOrigin("helper"),
        queueBehavior: "defer",
        timeoutMs: deadline - Date.now(),
        keepModel,
      },
    )
  } catch (promptError) {
    log("[look_at] Prompt dispatch failed; checking child session evidence:", promptError)
    shouldWaitForStatus = isAmbiguousPromptDispatchFailure(promptError)
    failure = promptError instanceof Error ? promptError.message : String(promptError)
  }

  let observedMessages: unknown[] | undefined
  let observedText: string | undefined
  if (shouldWaitForStatus && typeof ctx.client.session.status === "function") {
    const waitResult = await waitForLookAtSessionResult(ctx.client, sessionID, {
      allowStableIdleWithoutActivity: true,
      timeoutMs: Math.max(deadline - Date.now(), LAST_LOOK_MS),
    }).catch(async (error: unknown) => {
      // Nobody waits for it any more.
      const expired = Date.now() >= deadline
      const stopped = await abortWithTimeout(ctx.client, sessionID)
      if (!expired) throw error
      throw new Error(`${timedOut(timeoutMs)}, and its session ${sessionID} was ${stopped ? "stopped" : "asked to stop"}`, { cause: error })
    })
    observedText = waitResult.outcome.text ?? undefined
    if (observedText) {
      observedMessages = waitResult.messages
    }
  }

  let messages = observedMessages
  if (!messages) {
    log(`[look_at] Fetching messages from session ${sessionID}...`)
    const messagesResult = await ctx.client.session.messages({
      path: { id: sessionID },
    })

    if (messagesResult.error) {
      log("[look_at] Messages error:", messagesResult.error)
      return { text: `Error: Failed to get messages: ${messagesResult.error}` }
    }
    messages = messagesResult.data
  }
  log(`[look_at] Got ${messages.length} messages`)

  const responseText = observedText ?? extractLatestAssistantText(messages)
  if (!responseText) {
    log("[look_at] No assistant message found")
    const reason = latestAnswerError(messages) ?? failure
    return { text: `Error: No response from multimodal-looker agent${reason ? `${agentModel ? ` on ${agentModel.providerID}/${agentModel.modelID}` : ""}: ${reason}` : ""}` }
  }

  log(`[look_at] Got response, length: ${responseText.length}`)
  return { text: responseText, answeredBy: latestAnswerModel(messages) }
}
