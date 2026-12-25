import { normalizeReasoning, REASONING_LEVELS } from "@oh-my-opencode/model-core"
import type { OhMyOpenCodeConfig } from "../config"
import type { AgentOverrides } from "../config/schema/agent-overrides"
import { getSessionAgent } from "../features/claude-code-session-state"
import { ULTRAWORK_PATTERN } from "../hooks/keyword-detector/constants"
import { looksLikeSlashCommand } from "../hooks/keyword-detector/detector"
import { getUltraworkMessageMode } from "../hooks/keyword-detector/ultrawork-message"
import { log } from "../shared"
import { getAgentConfigKey } from "../shared/agent-display-names"
import { ProviderPinRegistry } from "../shared/provider-pin-registry"
import { getMessageModel, setMessageVariant } from "../shared/message-variant"
import { readOfferedVariants } from "../shared/offered-variants"
import { removeCodeAndDottedNames, typedPromptText } from "../shared/typed-prompt-text"

export function detectUltrawork(text: string): boolean {
  return ULTRAWORK_PATTERN.test(removeCodeAndDottedNames(text))
}

type ToastFn = {
  showToast: (o: { body: Record<string, unknown> }) => Promise<unknown>
}

function showToast(tui: unknown, title: string, message: string): void {
  const toastFn = tui as Partial<ToastFn>
  if (typeof toastFn.showToast !== "function") return
  toastFn
    .showToast({
      body: { title, message, variant: "warning" as const, duration: 3000 },
    })
    .catch(() => {})
}

export type UltraworkOverrideResult = {
  providerID?: string
  modelID?: string
  variant?: string
}

type ModelDescriptor = {
  providerID: string
  modelID: string
}

export function isSameModel(current: unknown, target: ModelDescriptor): boolean {
  if (typeof current !== "object" || current === null) return false
  const currentRecord = current as Record<string, unknown>
  return currentRecord["providerID"] === target.providerID && currentRecord["modelID"] === target.modelID
}

export function resolveUltraworkOverride(
  pluginConfig: OhMyOpenCodeConfig,
  inputAgentName: string | undefined,
  output: {
    message: Record<string, unknown>
    parts: Array<{ type: string; text?: string; [key: string]: unknown }>
  },
  sessionID?: string,
): UltraworkOverrideResult | null {
  if (sessionID && ProviderPinRegistry.has(sessionID)) return null
  if (getUltraworkMessageMode(output.message) === undefined) {
    const typed = typedPromptText(sessionID, output.parts)
    if (looksLikeSlashCommand(typed) || !detectUltrawork(typed)) return null
  }

  const messageAgentName = typeof output.message["agent"] === "string" ? (output.message["agent"] as string) : undefined
  const sessionAgentName = sessionID ? getSessionAgent(sessionID) : undefined
  const rawAgentName = inputAgentName ?? messageAgentName ?? sessionAgentName
  if (!rawAgentName || !pluginConfig.agents) return null

  const agentConfigKey = getAgentConfigKey(rawAgentName)
  const agentConfig = pluginConfig.agents[agentConfigKey as keyof AgentOverrides]
  const ultraworkConfig = agentConfig?.ultrawork
  const variant = ultraworkConfig?.reasoning ?? ultraworkConfig?.variant
  if (!ultraworkConfig?.model) return variant ? { variant } : null

  const modelParts = ultraworkConfig.model.split("/")
  if (modelParts.length < 2) return null

  return {
    providerID: modelParts[0],
    modelID: modelParts.slice(1).join("/"),
    variant,
  }
}

/** Where an effort stands in the one order of efforts; undefined for one it doesn't know, such as `thinking`. */
function effortRank(variant: string): number | undefined {
  const { level } = normalizeReasoning(variant)
  const rank = REASONING_LEVELS.findIndex((known) => known === level)
  return rank === -1 ? undefined : rank
}

function atLeast(variant: string, picked: string): boolean {
  const rank = effortRank(variant)
  const pickedRank = effortRank(picked)
  return rank !== undefined && pickedRank !== undefined && rank >= pickedRank
}

/**
 * The effort a message runs on in ultrawork mode, or "keep" to leave its model and effort alone. An effort the person
 * picked for the message is never lowered: words that ask for ultrawork may raise it, a mode that only goes on may not.
 */
function chooseEffort(args: {
  configured: string | undefined
  picked: string | undefined
  asked: boolean
  /** The efforts the model offers; undefined when unknown. */
  offered: readonly string[] | undefined
  switchesModel: boolean
}): { variant: string | undefined } | "keep" {
  const { picked, asked, offered = [], switchesModel } = args
  const configured = args.configured !== undefined && offered.includes(args.configured) ? args.configured : undefined
  if (picked === undefined) return configured !== undefined || switchesModel ? { variant: configured } : "keep"
  // The same name outside the order can mean something else on another model.
  if (switchesModel && effortRank(picked) === undefined) return "keep"
  if (asked && configured !== undefined && atLeast(configured, picked)) return { variant: configured }
  if (!switchesModel) return "keep"
  if (offered.includes(picked)) return { variant: picked }
  if (!asked) return "keep"
  const higher = offered
    .filter((variant) => atLeast(variant, picked))
    .sort((left, right) => (effortRank(left) ?? 0) - (effortRank(right) ?? 0))[0]
  return higher === undefined ? "keep" : { variant: higher }
}

/** `pickedVariant` is the effort the person picked for this message, as OpenCode received it with the prompt. */
export async function applyUltraworkModelOverrideOnMessage(
  pluginConfig: OhMyOpenCodeConfig,
  inputAgentName: string | undefined,
  output: {
    message: Record<string, unknown>
    parts: Array<{ type: string; text?: string; [key: string]: unknown }>
  },
  tui: unknown,
  sessionID?: string,
  client?: unknown,
  pickedVariant?: string,
): Promise<void> {
  const override = resolveUltraworkOverride(pluginConfig, inputAgentName, output, sessionID)
  if (!override) return

  const currentModel = getMessageModel(output.message)
  const targetModel =
    override.providerID && override.modelID
      ? { providerID: override.providerID, modelID: override.modelID }
      : currentModel
  if (!targetModel) return

  const switchesModel = !isSameModel(currentModel, targetModel)
  const picked = pickedVariant === "default" ? undefined : pickedVariant
  const effort = chooseEffort({
    configured: override.variant,
    picked,
    asked: getUltraworkMessageMode(output.message) !== "replayed",
    offered:
      override.variant !== undefined || picked !== undefined
        ? await readOfferedVariants(client, targetModel)
        : undefined,
    switchesModel,
  })
  if (effort === "keep") {
    log("[ultrawork-model-override] Kept the model and effort of the message", {
      ...targetModel,
      picked,
      configured: override.variant,
    })
    return
  }
  if (!switchesModel) {
    if (effort.variant) setMessageVariant(output.message, effort.variant)
    return
  }

  // OpenCode stores the message after this hook, so its model and effort change together.
  output.message.model = { ...targetModel, ...(effort.variant ? { variant: effort.variant } : {}) }
  const fromModel = currentModel?.modelID ?? "unknown"
  log(`[ultrawork-model-override] ${fromModel} -> ${targetModel.modelID}`, {
    agent: getAgentConfigKey(
      inputAgentName ?? (typeof output.message["agent"] === "string" ? output.message["agent"] : "unknown"),
    ),
    variant: effort.variant,
  })
  showToast(tui, "Ultrawork Model Override", `${fromModel} → ${targetModel.modelID}. Maximum precision engaged.`)
}
