import type { PluginInput } from "@opencode-ai/plugin"
import { isGpt5_5Model, isGpt6Model, isGptModel, isGptNativeSisyphusModel } from "../../agents/types"
import {
  getSessionAgent,
  isAgentRegistered,
  resolveRegisteredAgentName,
  updateSessionAgent,
} from "../../features/claude-code-session-state"
import { AGENT_MODEL_REQUIREMENTS, log } from "../../shared"
import { getAgentConfigKey } from "../../shared/agent-display-names"
import { getMessageModel, getMessageVariant, setMessageVariant } from "../../shared/message-variant"
import { readOfferedVariants } from "../../shared/offered-variants"
import { isThinkMessage } from "../think-mode/hook"

const TOAST_TITLE = "NEVER Use Sisyphus with GPT"
const TOAST_MESSAGE = [
  "Sisyphus works best with Claude Opus, and works fine with Kimi/GLM models.",
  "Do NOT use Sisyphus with GPT (except GPT-5.4, GPT-5.5, and GPT-5.6 Sol, which have GPT-native prompt support).",
  "For other GPT models, always use Hephaestus.",
].join("\n")
const ALL_GPT_TOAST_MESSAGE = [
  "This setup sends every GPT model to Hephaestus (sisyphus_agent.gpt_to_hephaestus), GPT-native Sisyphus prompts included.",
  "The message was switched to Hephaestus. Use a Claude, Kimi, or GLM model for Sisyphus.",
].join("\n")
const HEPHAESTUS_UNAVAILABLE_TOAST_MESSAGE = [
  "Sisyphus is running with a GPT model it has no native prompt for.",
  "Hephaestus is not available in this session (disabled, or its configured model is not a supported GPT model), so the agent was not switched.",
  "Use a Claude, Kimi, or GLM model for Sisyphus, or enable Hephaestus with a supported GPT model.",
].join("\n")

function showToast(ctx: PluginInput, sessionID: string, message: string): void {
  ctx.client.tui
    .showToast({
      body: {
        title: TOAST_TITLE,
        message,
        variant: "error",
        duration: 10000,
      },
    })
    .catch((error) => {
      log("[no-sisyphus-gpt] Failed to show toast", {
        sessionID,
        error,
      })
    })
}

function getNativeSisyphusGptVariant(model: { providerID: string; modelID: string }): string | undefined {
  if (isGpt5_5Model(model.modelID)) return "medium"
  if (isGpt6Model(model.modelID)) return "high"

  const chain = AGENT_MODEL_REQUIREMENTS["sisyphus"]?.fallbackChain ?? []
  const exactMatch = chain.find((entry) => entry.providers.includes(model.providerID) && entry.model === model.modelID)
  if (exactMatch?.variant !== undefined) {
    return exactMatch.variant
  }

  return chain.find((entry) => entry.model === model.modelID)?.variant
}

export type NoSisyphusGptHookOptions = {
  /** Send Sisyphus on any GPT model to Hephaestus, not only GPT models without a GPT-native Sisyphus prompt. */
  gptToHephaestus?: boolean
}

export function createNoSisyphusGptHook(ctx: PluginInput, options: NoSisyphusGptHookOptions = {}) {
  return {
    "chat.message": async (
      input: {
        sessionID: string
        agent?: string
        model?: { providerID: string; modelID: string }
      },
      output?: {
        message?: { agent?: string; model?: unknown; [key: string]: unknown }
      },
    ): Promise<void> => {
      const rawAgent = input.agent ?? getSessionAgent(input.sessionID) ?? ""
      const agentKey = getAgentConfigKey(rawAgent)
      const modelID = input.model?.modelID
      const native = !!modelID && (isGptNativeSisyphusModel(modelID) || isGpt6Model(modelID))
      const redirect =
        agentKey === "sisyphus" && !!modelID && isGptModel(modelID) && (!native || options.gptToHephaestus === true)

      // The model the message runs on: a fallback hook may have replaced the one asked for.
      const model = output?.message && getMessageModel(output.message)
      if (
        !redirect &&
        agentKey === "sisyphus" &&
        output?.message &&
        model &&
        (isGptNativeSisyphusModel(model.modelID) || isGpt6Model(model.modelID)) &&
        getMessageVariant(output.message) === undefined &&
        !isThinkMessage(output.message)
      ) {
        const variant = getNativeSisyphusGptVariant(model)
        if (variant !== undefined && (await readOfferedVariants(ctx.client, model))?.includes(variant) !== false) {
          setMessageVariant(output.message, variant)
        }
      }

      if (redirect) {
        if (!isAgentRegistered("hephaestus")) {
          showToast(ctx, input.sessionID, HEPHAESTUS_UNAVAILABLE_TOAST_MESSAGE)
          log("[no-sisyphus-gpt] Hephaestus is not registered; keeping Sisyphus instead of redirecting", {
            sessionID: input.sessionID,
            modelID,
          })
          return
        }

        const hephaestusAgent = resolveRegisteredAgentName("hephaestus") ?? "hephaestus"
        showToast(ctx, input.sessionID, native ? ALL_GPT_TOAST_MESSAGE : TOAST_MESSAGE)
        input.agent = hephaestusAgent
        if (output?.message) {
          output.message.agent = hephaestusAgent
        }
        updateSessionAgent(input.sessionID, "hephaestus")
      }
    },
  }
}
