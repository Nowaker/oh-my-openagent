import type { OhMyOpenCodeConfig } from "../../../config"
import { MODEL_PROVIDERS } from "../../../config/schema/provider-models"
import { mergeCategories } from "../../../shared/merge-categories"
import { AGENT_MODEL_REQUIREMENTS } from "../../../shared/model-requirements"
import {
  resolvePinnedCategoryExecution,
  resolvePinnedSubagentModel,
} from "../../../tools/delegate-task/provider-pinned-resolution"
import type { ProviderModelResolution } from "../framework/types"

/** What a `task` call that names a provider runs on, from the resolvers that call uses. A target without a pin is left out: that call fails. */
export function resolveProviderModels(
  config: Pick<OhMyOpenCodeConfig, "agents" | "categories" | "provider_models">,
): ProviderModelResolution[] {
  const context = { agentOverrides: config.agents, userCategories: config.categories, providerModels: config.provider_models }
  return MODEL_PROVIDERS.flatMap((provider) => {
    const agents = Object.keys(AGENT_MODEL_REQUIREMENTS).map((name) => {
      const pin = resolvePinnedSubagentModel(name, context, provider)
      return { kind: "agents" as const, name, model: "error" in pin ? undefined : pin.categoryModel }
    })
    const categories = Object.keys(mergeCategories(config.categories)).map((name) => ({
      kind: "categories" as const,
      name,
      model: resolvePinnedCategoryExecution({ category: name }, context, provider).categoryModel,
    }))
    return [...agents, ...categories].flatMap(({ kind, name, model }) =>
      model === undefined
        ? []
        : [
            {
              provider,
              kind,
              name,
              model: `${model.providerID}/${model.modelID}`,
              ...(model.variant ? { variant: model.variant } : {}),
            },
          ],
    )
  })
}
