import { tool, type PluginInput, type ToolDefinition } from "@opencode-ai/plugin"
import { DEFAULT_LOOK_AT_TIMEOUT_SECONDS } from "../../config/schema/look-at"
import { MODEL_PROVIDERS, type ProviderModelsConfig } from "../../config/schema/provider-models"
import type { BackgroundManager } from "../../features/background-agent"
import { hasProviderModelPins } from "../../shared/provider-model-pin"
import { LOOK_AT_DESCRIPTION, LOOK_AT_PROVIDER_DESCRIPTION } from "./constants"
import type { LookAtArgs } from "./types"
import { log } from "../../shared"
import type { LookAtArgsWithAlias } from "./look-at-arguments"
import { normalizeArgs, validateArgs } from "./look-at-arguments"
import { prepareLookAtInput } from "./look-at-input-preparer"
import { launchLookGroup } from "./look-at-group"
import { type LookAtSettings, resolveLookers } from "./look-at-models"
import { runLookAtSession } from "./look-at-session-runner"
import { getMissingLookAtFilePath } from "./missing-file-error"
import { acceptsTaskModelPicks } from "../delegate-task/task-model-default"

export { normalizeArgs, validateArgs } from "./look-at-arguments"

export type LookAtOptions = {
  /** `provider_models` at tool creation: present pin sets expose the `provider` argument. */
  readonly providerModels?: ProviderModelsConfig
  /** Read per call, so config edits apply without rebuilding tools. */
  readonly loadSettings?: () => LookAtSettings
  /** Runs the looks of a call with several models. */
  readonly manager?: BackgroundManager
}

const providerArgSchema = {
  provider: tool.schema
    .enum(MODEL_PROVIDERS)
    .optional()
    .describe(
      "The provider whose configured multimodal-looker model looks; fails when it has none.",
    ),
}

export function createLookAt(ctx: PluginInput, options: LookAtOptions = {}): ToolDefinition {
  const providerPinsConfigured = hasProviderModelPins(options.providerModels)
  const definition = tool({
    description: providerPinsConfigured ? LOOK_AT_DESCRIPTION + LOOK_AT_PROVIDER_DESCRIPTION : LOOK_AT_DESCRIPTION,
    args: {
      models: tool.schema
        .array(tool.schema.string())
        .optional()
        .describe(
          'Models that all look: "openai" or "anthropic" for its configured model, or an exact provider/model. None is replaced by another.',
        ),
      ...(providerPinsConfigured ? providerArgSchema : {}),
      file_path: tool.schema.string().optional().describe("Absolute path to the file to analyze"),
      file_paths: tool.schema.array(tool.schema.string()).optional().describe("Absolute paths to the files to analyze"),
      image_data: tool.schema.string().optional().describe("Base64 encoded image data (for clipboard/pasted images)"),
      image_data_list: tool.schema
        .array(tool.schema.string())
        .optional()
        .describe("Base64 encoded image data entries (for multiple clipboard/pasted images)"),
      goal: tool.schema.string().describe("What specific information to extract from the file"),
    },
    async execute(rawArgs: LookAtArgs, toolContext) {
      const startedAt = Date.now()
      const args = normalizeArgs(rawArgs as LookAtArgsWithAlias)
      const validationError = validateArgs(args)
      if (validationError) {
        log(`[look_at] Validation failed: ${validationError}`)
        return validationError
      }

      const preparedInputResult = prepareLookAtInput(args)
      if (!preparedInputResult.ok) {
        return preparedInputResult.error
      }

      const preparedInput = preparedInputResult.value
      const { sourceDescription } = preparedInput
      log(`[look_at] Analyzing ${sourceDescription}, goal: ${args.goal}`)

      let withNote = (result: string): string => result
      try {
        const settings = options.loadSettings?.() ?? { provider_models: options.providerModels }
        const timeoutMs = (settings.look_at?.timeout_seconds ?? DEFAULT_LOOK_AT_TIMEOUT_SECONDS) * 1000
        const lookers = await resolveLookers(rawArgs, { ctx, toolContext, settings, inputParts: preparedInput.inputParts })
        if ("error" in lookers) {
          log(`[look_at] No model to look: ${lookers.error}`)
          return `Error: ${lookers.error}`
        }
        withNote = lookers.withNote
        const { named, missing = [], picked } = lookers
        const look = { ctx, toolContext, goal: args.goal, inputParts: preparedInput.inputParts, startedAt, timeoutMs }
        if (named.length > 1) {
          if (!options.manager) throw new Error("several models need the background manager")
          return withNote(await launchLookGroup({ ...look, lookers: named, missing, manager: options.manager }))
        }
        return withNote(await runLookAtSession({ ...look, named: named[0], pickedModel: picked }))
      } catch (error) {
        const missingFilePath = getMissingLookAtFilePath(error, args)
        if (missingFilePath) {
          log(`[look_at] Missing file while analyzing ${sourceDescription}:`, error)
          return withNote(`Error: File not found: ${missingFilePath}`)
        }

        const errorMessage = error instanceof Error ? error.message : String(error)
        log(`[look_at] Unexpected error analyzing ${sourceDescription}:`, error)
        return withNote(`Error: Failed to analyze ${sourceDescription}: ${errorMessage}`)
      } finally {
        preparedInput.cleanup()
      }
    },
  })
  return acceptsTaskModelPicks(definition)
}
