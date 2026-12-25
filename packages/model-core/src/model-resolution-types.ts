import type { FallbackEntry } from "./model-requirements"

export interface DelegatedModelConfig {
  /** A person picked this model for the subtask's row, so the subtask stays on its provider whatever its parent runs on. */
  picked?: true
  providerID: string
  modelID: string
  variant?: string
  reasoning?: string
  reasoningEffort?: string
  temperature?: number
  top_p?: number
  maxTokens?: number
  thinking?: { type: "enabled" | "disabled"; budgetTokens?: number }
  tools?: Record<string, boolean>
}

export type ModelResolutionRequest = {
  intent?: {
    uiSelectedModel?: string
    userModel?: string
    categoryDefaultModel?: string
  }
  constraints: {
    availableModels: Set<string>
  }
  policy?: {
    fallbackChain?: FallbackEntry[]
    systemDefaultModel?: string
  }
}

export type ModelResolutionProvenance = "override" | "category-default" | "provider-fallback" | "system-default"

export type ModelResolutionResult = {
  model: string
  provenance: ModelResolutionProvenance
  variant?: string
  attempted?: string[]
  reason?: string
}
