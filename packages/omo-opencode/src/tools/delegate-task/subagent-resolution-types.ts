import type { FallbackEntry } from "../../shared/model-requirements"
import type { AgentInfo } from "./subagent-discovery"
import type { CategoryConfig } from "../../config/schema"
import type { TaskModelDefault, TaskModelPick } from "./task-model-default"
import type { DelegatedModelConfig } from "./types"

export interface ResolveSubagentExecutionOptions {
  allowSisyphusJuniorDirect?: boolean
  allowPrimaryAgentDelegation?: boolean
  /** The engine's lookup of picked models; without it the agent runs on its setting. */
  taskModelDefault?: TaskModelDefault
}

export interface ResolveSubagentExecutionResult {
  agentToUse: string
  categoryModel: DelegatedModelConfig | undefined
  fallbackChain?: FallbackEntry[]
  /** Why the model picked for this agent was passed over. */
  unusedPick?: TaskModelPick
  error?: string
}

export type SubagentRequestPreflight =
  | { readonly kind: "valid"; readonly agentName: string }
  | { readonly kind: "invalid"; readonly result: ResolveSubagentExecutionResult }

export type SubagentAgentMatch =
  | {
      readonly kind: "matched"
      readonly agentToUse: string
      readonly matchedAgent: AgentInfo
    }
  | { readonly kind: "error"; readonly result: ResolveSubagentExecutionResult }

export interface ResolvedSubagentModel {
  readonly categoryModel: DelegatedModelConfig | undefined
  readonly fallbackChain: FallbackEntry[] | undefined
  /** The category the agent takes its settings from, if it has one. */
  readonly agentCategoryConfig?: CategoryConfig
}
