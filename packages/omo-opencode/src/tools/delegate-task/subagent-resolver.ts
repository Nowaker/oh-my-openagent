import type { DelegateTaskArgs } from "./types"
import type { ExecutorContext } from "./executor-types"
import { getAgentConfigKey } from "../../shared/agent-display-names"
import { log } from "../../shared/logger"
import { resolveSubagentAgentMatch } from "./subagent-agent-match"
import { applyParamsToPick, resolvePinnedSubagentModel } from "./provider-pinned-resolution"
import { resolveSubagentModel } from "./subagent-model-resolution"
import { validateSubagentRequest } from "./subagent-request-preflight"
import { fallbacksAfterPick, resolveTaskModelPick } from "./task-model-default"
import type { ResolveSubagentExecutionOptions, ResolveSubagentExecutionResult } from "./subagent-resolution-types"

export type { ResolveSubagentExecutionOptions, ResolveSubagentExecutionResult }

export async function resolveSubagentExecution(
  args: DelegateTaskArgs,
  executorCtx: ExecutorContext,
  parentAgent: string | undefined,
  categoryExamples: string,
  options: ResolveSubagentExecutionOptions = {},
): Promise<ResolveSubagentExecutionResult> {
  const preflight = validateSubagentRequest(args, parentAgent, categoryExamples, options)
  if (preflight.kind === "invalid") {
    return preflight.result
  }

  let agentToUse = preflight.agentName

  try {
    const agentMatch = await resolveSubagentAgentMatch(agentToUse, executorCtx, options)
    if (agentMatch.kind === "error") {
      return agentMatch.result
    }

    agentToUse = agentMatch.agentToUse
    if (args.provider) {
      const pinned = resolvePinnedSubagentModel(agentToUse, executorCtx, args.provider)
      if ("error" in pinned) {
        return { agentToUse: "", categoryModel: undefined, error: pinned.error }
      }
      return { agentToUse, categoryModel: pinned.categoryModel }
    }
    const pick = await resolveTaskModelPick(
      options.pickCall,
      { kind: "agent", name: getAgentConfigKey(agentToUse, executorCtx.agentOverrides) },
      executorCtx.client,
    )
    const { categoryModel, fallbackChain, agentCategoryConfig } = await resolveSubagentModel(
      agentToUse,
      agentMatch.matchedAgent,
      executorCtx,
      { peek: pick?.kind === "used" },
    )
    if (pick?.kind === "used") {
      return {
        agentToUse,
        categoryModel: applyParamsToPick(pick.model, agentCategoryConfig),
        fallbackChain: fallbacksAfterPick(pick.model, { model: categoryModel, fallbackChain }),
      }
    }
    return { agentToUse, categoryModel, fallbackChain, ...(pick ? { unusedPick: pick } : {}) }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    log("[delegate-task] Failed to resolve subagent execution", {
      requestedAgent: agentToUse,
      parentAgent,
      error: errorMessage,
    })

    return {
      agentToUse: "",
      categoryModel: undefined,
      error: `Failed to delegate to agent "${agentToUse}": ${errorMessage}`,
    }
  }
}
