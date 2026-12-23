import { isDeepStrictEqual } from "node:util"
import { isRecord } from "@oh-my-opencode/utils"
import type { WrittenAgentOptions } from "../plugin-handlers/written-agent-options"
import { getSessionPromptParams } from "../shared/session-prompt-params-state"
import { getModelCapabilities, log, resolveCompatibleModelSettings } from "../shared"
import { readEffectiveAutoSwitchRoute } from "./auto-switch"

const SAFE_MAX_OUTPUT_TOKENS_FALLBACK = 4096

export type ChatParamsInput = {
  sessionID: string
  agent: { name?: string }
  model: { providerID: string; modelID: string }
  provider: { id: string }
  message: { variant?: string }
}

type ChatParamsHookInput = ChatParamsInput & {
  rawMessage?: Record<string, unknown>
  runtimeModel?: Record<string, unknown>
}

export type ChatParamsOutput = {
  temperature?: number
  topP?: number
  topK?: number
  maxOutputTokens?: number
  options: Record<string, unknown>
}

function buildChatParamsInput(raw: unknown): ChatParamsHookInput | null {
  if (!isRecord(raw)) return null

  const sessionID = raw.sessionID
  const agent = raw.agent
  const model = raw.model
  const provider = raw.provider
  const message = raw.message

  if (typeof sessionID !== "string") return null
  if (!isRecord(model)) return null
  if (!isRecord(provider)) return null
  if (!isRecord(message)) return null

  let agentName: string | undefined
  if (typeof agent === "string") {
    agentName = agent
  } else if (isRecord(agent)) {
    const name = agent.name
    if (typeof name === "string") {
      agentName = name
    }
  }
  if (!agentName) return null

  const providerID = model.providerID
  const modelID =
    typeof model.modelID === "string" ? model.modelID : typeof model.id === "string" ? model.id : undefined
  const providerId = isRecord(provider.info) ? provider.info.id : provider.id
  if (typeof providerID !== "string") return null
  if (typeof modelID !== "string") return null
  if (typeof providerId !== "string") return null

  return {
    sessionID,
    agent: { name: agentName },
    model: { providerID, modelID },
    provider: { id: providerId },
    message,
    rawMessage: message,
    runtimeModel: isRecord(model.capabilities) ? model : undefined,
  }
}

function isChatParamsOutput(raw: unknown): raw is ChatParamsOutput {
  if (!isRecord(raw)) return false
  if (!isRecord(raw.options)) {
    raw.options = {}
  }
  return isRecord(raw.options)
}

/** Every `anthropic-*` provider serves the same Claude models, and an agent moves between them. */
function providerFamily(providerID: string): string {
  return providerID.startsWith("anthropic-") ? "anthropic" : providerID
}

/**
 * Takes out what a user wrote for the provider of the agent's configured model when the request goes to
 * another one, which may refuse it. The output limit means the same everywhere and stays, and so does a
 * value that a variant has put in place of the written one.
 */
function dropOptionsWrittenForAnotherProvider(
  output: ChatParamsOutput,
  written: WrittenAgentOptions | undefined,
  providerID: string,
): void {
  if (!written || providerFamily(written.providerID) === providerFamily(providerID)) return
  const foreign = Object.entries(written.options).filter(
    ([key, value]) => key !== "maxTokens" && isDeepStrictEqual(output.options[key], value),
  )
  if (foreign.length === 0) return
  const names = foreign.map(([key]) => key)
  output.options = Object.fromEntries(Object.entries(output.options).filter(([key]) => !names.includes(key)))
  log(`[plugin] ${names.join(", ")} written for ${written.providerID} not sent to ${providerID}`)
}

/** OpenCode has no agent setting for the output limit, so a written one travels in the agent's options (see written-agent-options.ts). */
function moveMaxTokensOutOfOptions(output: ChatParamsOutput): void {
  const { maxTokens, ...options } = output.options
  if (typeof maxTokens !== "number") return
  output.options = options
  // OpenCode sends OpenAI no limit, as the Codex CLI does; a written one does not bring it back.
  if (output.maxOutputTokens !== undefined) output.maxOutputTokens = maxTokens
}

export function createChatParamsHandler(
  args: {
    client?: unknown
    writtenOptions?: (agentName: string) => WrittenAgentOptions | undefined
  } = {},
): (input: unknown, output: unknown) => Promise<void> {
  return async (input, output): Promise<void> => {
    const normalizedInput = buildChatParamsInput(input)
    if (!normalizedInput) return
    if (!isChatParamsOutput(output)) return

    const { name: agentName } = normalizedInput.agent
    const written = agentName === undefined ? undefined : args.writtenOptions?.(agentName)
    dropOptionsWrittenForAnotherProvider(output, written, normalizedInput.model.providerID)
    // Before the settings of a category or fallback, which win over the agent's.
    moveMaxTokensOutOfOptions(output)

    const effective = readEffectiveAutoSwitchRoute(input)
    const storedPromptParams = effective ? undefined : getSessionPromptParams(normalizedInput.sessionID)
    if (storedPromptParams) {
      if (storedPromptParams.temperature !== undefined) {
        output.temperature = storedPromptParams.temperature
      }
      if (storedPromptParams.topP !== undefined) {
        output.topP = storedPromptParams.topP
      }
      if (typeof storedPromptParams.maxOutputTokens === "number" && storedPromptParams.maxOutputTokens > 0) {
        ;(output as Record<string, unknown>).maxOutputTokens = storedPromptParams.maxOutputTokens
      }
      if (storedPromptParams.options) {
        output.options = {
          ...output.options,
          ...storedPromptParams.options,
        }
      }
    }

    const capabilities = getModelCapabilities({
      providerID: normalizedInput.model.providerID,
      modelID: normalizedInput.model.modelID,
      runtimeModel: normalizedInput.runtimeModel,
    })

    const compatibility = resolveCompatibleModelSettings({
      providerID: normalizedInput.model.providerID,
      modelID: normalizedInput.model.modelID,
      desired: {
        variant:
          effective?.variant ??
          (typeof normalizedInput.message.variant === "string" ? normalizedInput.message.variant : undefined),
        reasoningEffort:
          typeof output.options.reasoningEffort === "string" ? output.options.reasoningEffort : undefined,
        temperature: typeof output.temperature === "number" ? output.temperature : undefined,
        topP: typeof output.topP === "number" ? output.topP : undefined,
        maxTokens: typeof output.maxOutputTokens === "number" ? output.maxOutputTokens : undefined,
        thinking: isRecord(output.options.thinking) ? output.options.thinking : undefined,
      },
      capabilities,
    })

    if (!effective && normalizedInput.rawMessage) {
      if (compatibility.variant !== undefined) {
        normalizedInput.rawMessage.variant = compatibility.variant
      } else {
        delete normalizedInput.rawMessage.variant
      }
    }

    if (compatibility.reasoningEffort !== undefined) {
      output.options.reasoningEffort = compatibility.reasoningEffort
    } else if ("reasoningEffort" in output.options) {
      delete output.options.reasoningEffort
    }

    if ("temperature" in compatibility) {
      if (compatibility.temperature !== undefined) {
        output.temperature = compatibility.temperature
      } else {
        delete output.temperature
      }
    }

    if ("topP" in compatibility) {
      if (compatibility.topP !== undefined) {
        output.topP = compatibility.topP
      } else {
        delete output.topP
      }
    }

    if ("maxTokens" in compatibility) {
      if (compatibility.maxTokens !== undefined && compatibility.maxTokens > 0) {
        output.maxOutputTokens = compatibility.maxTokens
      } else {
        const originalMaxOutputTokens =
          typeof output.maxOutputTokens === "number" ? output.maxOutputTokens : compatibility.maxTokens
        output.maxOutputTokens = SAFE_MAX_OUTPUT_TOKENS_FALLBACK
        if (typeof originalMaxOutputTokens === "number" && originalMaxOutputTokens <= 0) {
          log(
            `[plugin] maxOutputTokens=${originalMaxOutputTokens} is non-positive; using safe fallback ${SAFE_MAX_OUTPUT_TOKENS_FALLBACK}`,
          )
        }
      }
    }

    if ("thinking" in compatibility) {
      // An agent keeps the thinking config it was given when the session or a category moves it to another model.
      const change = compatibility.changes.find(({ field }) => field === "thinking")
      if (change) {
        const model = `${normalizedInput.model.providerID}/${normalizedInput.model.modelID}`
        log(`[plugin] ${model} does not take thinking ${change.from}; sending ${change.to ?? "none"}`)
      }
      if (compatibility.thinking !== undefined) {
        output.options.thinking = compatibility.thinking
      } else {
        delete output.options.thinking
      }
    }
  }
}
