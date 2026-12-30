import { getAgentConfigKey } from "../../shared/agent-display-names"
import { lowerReasoningForModel } from "../../shared/agent-variant"
import { isClaudeOnlyRoute } from "../../shared/provider-inheritance"
import { mergeCategories } from "../../shared/merge-categories"
import { normalizeSDKResponse } from "../../shared/normalize-sdk-response"
import { isRecord } from "../../shared/record-type-guard"
import { resolveCategoryExecution } from "./category-resolver"
import { getAvailableModelsForDelegateTask } from "./available-models"
import type { ExecutorContext } from "./executor-types"
import { readSessionModel } from "./fork-subagent"
import { SISYPHUS_JUNIOR_AGENT } from "./sisyphus-junior-agent"
import { type AgentInfo, listCallableAgents, mergeWithClaudeCodeAgents } from "./subagent-discovery"
import { resolveSubagentModel } from "./subagent-model-resolution"
import { canPickModelFor, type TaskModelTarget } from "./task-model-default"
import type { DelegatedModelConfig } from "./types"

export type TaskModelRow = TaskModelTarget & {
  /** What the row runs on by OMO's setting; null when that is left to OpenCode. */
  readonly model: string | null
  /** The effort that then applies; null for the model's own default. */
  readonly variant: string | null
  /** Why the row cannot run by its setting now. */
  readonly unavailable?: string
}

export type TaskModelRows = {
  readonly rows: readonly TaskModelRow[]
  /** Why picks do not apply in this session. */
  readonly notApplied?: string
}

type ListedAgent = AgentInfo & { readonly variant?: string }

/** The newest messages are enough to find the model of the last turn. */
const NEWEST_MESSAGES = 32

function dataOf(response: unknown, what: string): unknown {
  if (isRecord(response) && response.error) {
    throw new Error(`${what} could not be read: ${JSON.stringify(response.error)}`)
  }
  return normalizeSDKResponse<unknown>(response, undefined, { preferResponseOnMissingData: true })
}

/** The effort a child gets on this model: the setting's own, or else that of an agent pinned to the same model. */
function appliedVariant(model: DelegatedModelConfig, agent: ListedAgent | undefined): string | null {
  const lowered = lowerReasoningForModel(model.reasoning, model)
  const own =
    model.reasoning === undefined
      ? (model.reasoningEffort ?? model.variant)
      : (lowered.reasoningEffort ?? lowered.variant)
  const pinned = agent?.model
  const pinnedModel = typeof pinned === "object" ? `${pinned.providerID}/${pinned.modelID}` : pinned
  const variant = own ?? (pinnedModel === `${model.providerID}/${model.modelID}` ? agent?.variant : undefined)
  return variant === undefined || variant === "default" ? null : variant
}

function describe(
  target: TaskModelTarget,
  model: DelegatedModelConfig | undefined,
  agent: ListedAgent | undefined,
): TaskModelRow {
  return model
    ? { ...target, model: `${model.providerID}/${model.modelID}`, variant: appliedVariant(model, agent) }
    : { ...target, model: null, variant: null }
}

/**
 * Every enabled category and callable agent on OMO's own setting, whatever is picked. Nothing is changed and no turn of
 * a round-robin list is used; it rejects when the agents, the configuration or the session cannot be read.
 */
export async function readTaskModelRows(executorCtx: ExecutorContext, sessionID: string): Promise<TaskModelRows> {
  const { client, agentOverrides } = executorCtx
  const [parent, availableModels, agentsData, configData] = await Promise.all([
    readSessionModel(client, sessionID, NEWEST_MESSAGES),
    getAvailableModelsForDelegateTask(client),
    client.app.agents().then((response) => dataOf(response, "The agents")),
    client.config.get().then((response) => dataOf(response, "The configuration")),
  ])
  if (!Array.isArray(agentsData)) throw new Error("The agents could not be read")
  const served = agentsData as ListedAgent[]
  const systemDefaultModel = isRecord(configData) && typeof configData.model === "string" ? configData.model : undefined
  const listed: ListedAgent[] =
    executorCtx.claudeCodeAgentsEnabled === false ? served : mergeWithClaudeCodeAgents(served, executorCtx.directory)
  const resolution = { peek: true, availableModels }
  const keyOf = (agent: ListedAgent) => getAgentConfigKey(agent.name, agentOverrides)
  const junior = served.find((agent) => keyOf(agent) === getAgentConfigKey(SISYPHUS_JUNIOR_AGENT))

  const categories = Object.keys(mergeCategories(executorCtx.userCategories)).map(
    async (name): Promise<TaskModelRow> => {
      const target: TaskModelTarget = { kind: "category", name }
      const { categoryModel, error } = await resolveCategoryExecution(
        { category: name, description: "", prompt: "", run_in_background: true, load_skills: [] },
        executorCtx,
        undefined,
        systemDefaultModel,
        resolution,
      )
      return error === undefined
        ? describe(target, categoryModel, junior)
        : { ...target, model: null, variant: null, unavailable: error.split("\n", 1)[0] ?? error }
    },
  )
  const callable = new Map<string, ListedAgent>()
  for (const agent of listCallableAgents(listed)) {
    const key = keyOf(agent)
    if (canPickModelFor(key) && !callable.has(key)) callable.set(key, agent)
  }
  const agents = [...callable].map(async ([name, agent]): Promise<TaskModelRow> => {
    const { categoryModel } = await resolveSubagentModel(agent.name, agent, executorCtx, resolution)
    return describe({ kind: "agent", name }, categoryModel, agent)
  })

  return {
    rows: [...(await Promise.all(categories)), ...(await Promise.all(agents))],
    ...(parent && isClaudeOnlyRoute(parent.providerID)
      ? {
          notApplied: `This session runs on ${parent.providerID}, so its subtasks stay on that route and keep OMO's setting.`,
        }
      : {}),
  }
}
