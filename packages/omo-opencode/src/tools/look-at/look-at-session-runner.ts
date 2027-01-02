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
import { abortChildSession, waitForLookAtSessionResult } from "./session-poller"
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
  /** How long the model may take. */
  timeoutMs: number
}

export async function runLookAtSession(input: RunLookAtSessionInput): Promise<string> {
  const { ctx, toolContext, goal, inputParts, named, timeoutMs } = input
  const model = named?.model ?? input.pickedModel
  const fileParts = inputParts.filter((part): part is LookAtFilePart => part.type === "file")
  const prompt = buildLookAtPrompt(goal, fileParts)
  const { agentModel: chosenModel, agentVariant } = model
    ? {
        agentModel: { providerID: model.providerID, modelID: model.modelID, ...(named ? {} : { picked: true as const }) },
        agentVariant: model.variant,
      }
    : await resolveMultimodalLookerAgentMetadata(ctx)
  const { model: agentModel, note } = named?.exact ? { model: chosenModel } : await inheritParentProvider(ctx, toolContext, chosenModel)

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
      return `Error: Failed to create session (Unauthorized). This may be due to:
1. OAuth token restrictions (e.g., Claude Code credentials are restricted to Claude Code only)
2. Provider authentication issues
3. Session permission inheritance problems

Try using a different provider or API key authentication.

Original error: ${createResult.error}`
    }

    return `Error: Failed to create session: ${createResult.error}`
  }

  const sessionID = createResult.data.id
  log(`[look_at] Created session: ${sessionID}`)
  const dispatch = { ctx, sessionID, prompt, fileCount: fileParts.length, inputParts, agentModel, agentVariant, timeoutMs, keepModel: named?.listed }
  if (named) ProviderPinRegistry.register(sessionID, named.provider)
  try {
    const { text, answeredBy } = await collectLookAtResult(dispatch)
    return withNote(withNote(text, note), named?.listed && agentModel && otherModelNote(agentModel, answeredBy))
  } finally {
    ProviderPinRegistry.remove(sessionID)
  }
}

function otherModelNote(asked: { providerID: string; modelID: string }, answeredBy: string | undefined): string | undefined {
  const name = `${asked.providerID}/${asked.modelID}`
  return answeredBy && !isSameModel(name, answeredBy) ? `This answer is from ${answeredBy}, although ${name} was asked.` : undefined
}

export async function placeLooker(
  ctx: PluginInput,
  toolContext: ToolContext,
  { model, exact }: NamedLooker,
): Promise<{ readonly model: PinnedModel; readonly note?: string }> {
  if (exact) return { model }
  const placed = await inheritParentProvider(ctx, toolContext, model)
  return { model: placed.model ?? model, note: placed.note }
}

/** The looker follows its parent's provider and tier like every other child, also in staying on a picked model (`../../shared/provider-inheritance`). */
async function inheritParentProvider<T extends { readonly providerID: string; readonly modelID: string; readonly picked?: true }>(
  ctx: PluginInput,
  toolContext: ToolContext,
  model: T | undefined,
): Promise<{ readonly model: T | undefined; readonly note?: string }> {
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
  readonly timeoutMs: number
  /** The call named this model, so none that the engine suggests instead is tried. */
  readonly keepModel: true | undefined
}

type LookAtAnswer = { readonly text: string; readonly answeredBy?: string }

/** After the prompt ran into the time limit its answer may just have been stored. */
const LAST_LOOK_MS = 1_000

async function collectLookAtResult(dispatch: LookAtDispatch): Promise<LookAtAnswer> {
  const { ctx, sessionID, prompt, fileCount, inputParts, agentModel, agentVariant, timeoutMs, keepModel } = dispatch
  const deadline = Date.now() + timeoutMs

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
        timeoutMs,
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
      await abortChildSession(ctx.client, sessionID)
      if (Date.now() < deadline) throw error
      throw new Error(`timed out after ${timeoutMs / 1000} seconds (look_at.timeout_seconds), and its session ${sessionID} was stopped`, { cause: error })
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
