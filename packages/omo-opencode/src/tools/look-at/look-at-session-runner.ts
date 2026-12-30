import type { PluginInput } from "@opencode-ai/plugin"
import type { ToolContext } from "@opencode-ai/plugin/tool"
import { isAmbiguousPromptDispatchFailure, log, promptSyncWithModelSuggestionRetry } from "../../shared"
import { createInternalAgentTextPart } from "../../shared/internal-initiator-marker"
import { createPromptOrigin } from "../../shared/prompt-origin"
import { extractLatestAssistantText } from "./assistant-message-extractor"
import { MULTIMODAL_LOOKER_AGENT } from "./constants"
import { READ_ENABLED, buildLookAtPrompt } from "./look-at-prompt"
import type { LookAtFilePart, LookAtInputPart } from "./look-at-input-preparer"
import { resolveMultimodalLookerAgentMetadata } from "./multimodal-agent-metadata"
import { waitForLookAtSessionResult } from "./session-poller"
import type { ModelProvider } from "../../config/schema/provider-models"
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
  /** look_at(provider): the provider's multimodal-looker pin, used instead of the registered or dynamic model. */
  providerPin?: { readonly provider: ModelProvider; readonly model: PinnedModel }
  /** The model a person picked for multimodal-looker, used the same way. */
  pickedModel?: { readonly providerID: string; readonly modelID: string; readonly variant?: string }
}

export async function runLookAtSession(input: RunLookAtSessionInput): Promise<string> {
  const { ctx, toolContext, goal, inputParts, providerPin } = input
  const model = providerPin?.model ?? input.pickedModel
  const fileParts = inputParts.filter((part): part is LookAtFilePart => part.type === "file")
  const prompt = buildLookAtPrompt(goal, fileParts)
  const { agentModel: chosenModel, agentVariant } = model
    ? {
        agentModel: { providerID: model.providerID, modelID: model.modelID, ...(providerPin ? {} : { picked: true as const }) },
        agentVariant: model.variant,
      }
    : await resolveMultimodalLookerAgentMetadata(ctx)
  const { model: agentModel, note } = await inheritParentProvider(ctx, toolContext, chosenModel)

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
  const dispatch = { ctx, sessionID, prompt, fileCount: fileParts.length, inputParts, agentModel, agentVariant }
  if (!providerPin) {
    return withNote(await collectLookAtResult(dispatch), note)
  }
  ProviderPinRegistry.register(sessionID, providerPin.provider)
  try {
    return withNote(await collectLookAtResult(dispatch), note)
  } finally {
    ProviderPinRegistry.remove(sessionID)
  }
}

/** The looker follows its parent's provider and tier like every other child, also in staying on a picked model (`../../shared/provider-inheritance`). */
async function inheritParentProvider(
  ctx: PluginInput,
  toolContext: ToolContext,
  model: { providerID: string; modelID: string; picked?: true } | undefined,
): Promise<{ readonly model: typeof model; readonly note?: string }> {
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
}

async function collectLookAtResult(dispatch: LookAtDispatch): Promise<string> {
  const { ctx, sessionID, prompt, fileCount, inputParts, agentModel, agentVariant } = dispatch

  log(`[look_at] Sending prompt with ${fileCount} file(s) to session ${sessionID}`)
  let shouldWaitForStatus = true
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
      },
    )
  } catch (promptError) {
    log("[look_at] Prompt dispatch failed; checking child session evidence:", promptError)
    shouldWaitForStatus = isAmbiguousPromptDispatchFailure(promptError)
  }

  let observedMessages: unknown[] | undefined
  let observedText: string | undefined
  if (shouldWaitForStatus && typeof ctx.client.session.status === "function") {
    const waitResult = await waitForLookAtSessionResult(ctx.client, sessionID, {
      allowStableIdleWithoutActivity: true,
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
      return `Error: Failed to get messages: ${messagesResult.error}`
    }
    messages = messagesResult.data
  }
  log(`[look_at] Got ${messages.length} messages`)

  const responseText = observedText ?? extractLatestAssistantText(messages)
  if (!responseText) {
    log("[look_at] No assistant message found")
    return "Error: No response from multimodal-looker agent"
  }

  log(`[look_at] Got response, length: ${responseText.length}`)
  return responseText
}
