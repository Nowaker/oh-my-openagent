import type { FallbackModelObject } from "./fallback-model-object"

export type FallbackEntry = {
  providers: string[]
  model: string
  variant?: string // Entry-specific variant (e.g., GPT->high, Opus->max)
  reasoning?: string
  reasoningEffort?: FallbackModelObject["reasoningEffort"]
  temperature?: number
  top_p?: number
  maxTokens?: number
  thinking?: { type: "enabled" | "disabled"; budgetTokens?: number }
  /** The loaner tier this entry is on only because the parent session runs there; a provider somebody configured has none. */
  inheritedTier?: string
}

export type ModelRequirement = {
  fallbackChain: FallbackEntry[]
  variant?: string // Default variant (used when entry doesn't specify one)
  requiresModel?: string // If set, only activates when this model is available (fuzzy match)
  requiresAnyModel?: boolean // If true, requires at least ONE model in fallbackChain to be available (or empty availability treated as unavailable)
  requiresProvider?: string[] // If set, only activates when any of these providers is connected
}
