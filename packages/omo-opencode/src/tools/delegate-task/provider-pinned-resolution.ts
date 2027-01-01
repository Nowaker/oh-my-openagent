import type { CategoryConfig } from "../../config/schema"
import type { ModelProvider } from "../../config/schema/provider-models"
import { getAgentConfigKey } from "../../shared/agent-display-names"
import { resolveProviderModelPin } from "../../shared/provider-model-pin"
import { resolveCategoryConfig } from "./categories"
import { resolveCategoryName } from "./category-name"
import { resolveCategoryPromptAppendForModel } from "./category-prompt-append"
import { categoryResolutionError, type CategoryResolutionResult } from "./category-resolution-result"
import { applyCategoryParams } from "./delegated-model-config"
import type { ExecutorContext } from "./executor-types"
import { SISYPHUS_JUNIOR_AGENT } from "./sisyphus-junior-agent"
import { fallbacksAfterPick } from "./task-model-default"
import { isUnstableModelName } from "./unstable-model-name"
import type { DelegatedModelConfig, DelegateTaskArgs } from "./types"

type PinnedExecutionContext = Pick<ExecutorContext, "userCategories" | "providerModels" | "agentOverrides">

/**
 * A category on a model that replaces every other source (category model, Junior model, builtin default). The category
 * still supplies its prompt append, prompt budget and tool permissions.
 */
function runCategoryOn(
  args: Pick<DelegateTaskArgs, "category">,
  executorCtx: PinnedExecutionContext,
  source: {
    readonly modelFor: (categoryName: string) => { readonly model: DelegatedModelConfig } | { readonly error: string }
    /** Whether the category's temperature, top_p and token limit apply too. */
    readonly withParams: boolean
    readonly isUnstableModel: (model: DelegatedModelConfig) => boolean
  },
): CategoryResolutionResult {
  const { name: categoryName, exists, enabled } = resolveCategoryName(args.category ?? "", executorCtx.userCategories)
  const resolved = exists ? resolveCategoryConfig(categoryName, { userCategories: executorCtx.userCategories }) : null
  if (!resolved) {
    const allCategoryNames = enabled.join(", ")
    return categoryResolutionError(`Unknown category: "${categoryName}". Available: ${allCategoryNames}`)
  }

  const chosen = source.modelFor(categoryName)
  if ("error" in chosen) {
    return categoryResolutionError(chosen.error)
  }

  const { config } = resolved
  const actualModel = `${chosen.model.providerID}/${chosen.model.modelID}`
  return {
    agentToUse: SISYPHUS_JUNIOR_AGENT,
    categoryModel: source.withParams
      ? applyParamsToPick(chosen.model, config)
      : { ...chosen.model, ...(config.tools !== undefined ? { tools: config.tools } : {}) },
    categoryPromptAppend: resolveCategoryPromptAppendForModel(
      categoryName,
      actualModel,
      resolved.promptAppend,
      executorCtx.userCategories?.[categoryName]?.prompt_append,
    ),
    maxPromptTokens: config.max_prompt_tokens,
    modelInfo: { model: actualModel, type: "user-defined", source: "override" },
    actualModel,
    isUnstableAgent: config.is_unstable_agent ?? source.isUnstableModel(chosen.model),
    fallbackChain: undefined,
  }
}

/** A category's parameters on a picked model. Its effort and thinking budget were set for another one. */
export function applyParamsToPick(
  pick: DelegatedModelConfig,
  config: CategoryConfig | undefined,
): DelegatedModelConfig {
  return applyCategoryParams(
    pick,
    config && { ...config, reasoning: undefined, reasoningEffort: undefined, thinking: undefined },
  )
}

/** task(category, provider): the provider's category pin, without fallbacks. */
export function resolvePinnedCategoryExecution(
  args: Pick<DelegateTaskArgs, "category">,
  executorCtx: PinnedExecutionContext,
  provider: ModelProvider,
): CategoryResolutionResult {
  return runCategoryOn(args, executorCtx, {
    modelFor: (categoryName) =>
      resolveProviderModelPin(executorCtx.providerModels, provider, "categories", categoryName),
    withParams: false,
    isUnstableModel: () => false,
  })
}

/**
 * A category on the model a person picked for it. `setting` is what OMO would have run it on, which comes first when the
 * pick fails; it may be an error, such as a required model that is missing.
 */
export function resolvePickedCategoryExecution(
  args: DelegateTaskArgs,
  executorCtx: ExecutorContext,
  pick: DelegatedModelConfig,
  setting: CategoryResolutionResult,
): CategoryResolutionResult {
  return {
    ...runCategoryOn(args, executorCtx, {
      modelFor: () => ({ model: pick }),
      withParams: true,
      isUnstableModel: ({ modelID }) => isUnstableModelName(modelID),
    }),
    fallbackChain: fallbacksAfterPick(pick, { model: setting.categoryModel, fallbackChain: setting.fallbackChain }),
  }
}

/** task(subagent_type, provider): the provider's agent pin is the only model source. */
export function resolvePinnedSubagentModel(
  agentToUse: string,
  executorCtx: PinnedExecutionContext,
  provider: ModelProvider,
): { readonly categoryModel: DelegatedModelConfig } | { readonly error: string } {
  const agent = getAgentConfigKey(agentToUse, executorCtx.agentOverrides)
  const pin = resolveProviderModelPin(executorCtx.providerModels, provider, "agents", agent)
  return "error" in pin ? pin : { categoryModel: pin.model }
}
