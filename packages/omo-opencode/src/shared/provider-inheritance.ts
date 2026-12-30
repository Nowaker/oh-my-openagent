import type { FallbackEntry } from "./model-requirements"
import { log } from "./logger"

/**
 * A child runs on the kind of accounts its parent runs on.
 *
 * Vibeterm adds providers to opencode's config that reach the same models
 * through other Meridian accounts. A child's own model comes from a category,
 * an agent pin, a `provider` pin or a fallback chain, which name plain
 * `anthropic/<model>` or `openai/<model>` and would send the parent's work to
 * any account. So once that model is chosen, only its provider moves:
 *
 * - `anthropic-cybersec`: accounts holding Cyber Verification Program access.
 *   Its `anthropic` children stay there.
 * - `anthropic-restricted`: accounts WITHOUT that access, so their allowance is
 *   kept for cybersec work. Its `anthropic` children stay there too.
 * - The loaner tiers `prioritized` and `unrestricted`, one provider per family
 *   (`anthropic-<tier>`, `openai-<tier>`): borrowed accounts, opened further
 *   than plain work may use them. Children of BOTH families stay on the tier.
 *
 * Only a plain provider ever moves: a pin that names a tier or any other
 * provider is a choice of its own. A model the engine does not list under the
 * target stays plain, logged.
 *
 * Vibeterm applies the cybersec rule to the sessions it spawns and prompts too
 * (opencode-tools `_lib/cybersec-inheritance`).
 */
export const CYBERSEC_PROVIDER = "anthropic-cybersec"
export const RESTRICTED_PROVIDER = "anthropic-restricted"
const CLAUDE_ONLY_PROVIDERS: ReadonlySet<string> = new Set([CYBERSEC_PROVIDER, RESTRICTED_PROVIDER])
const FAMILY_ROUTE = /^(anthropic|openai)(?:-(prioritized|unrestricted))?$/

export type ModelRef = { readonly providerID: string; readonly modelID: string }

/** Whether the engine lists `modelID` under `providerID`. */
export type ModelListed = (modelID: string, providerID: string) => boolean

export interface InheritanceContext {
  readonly sessionID: string
  readonly agent?: string
  readonly listed: ModelListed
}

/** Whether a provider is a route for Claude work alone, `anthropic-cybersec` or `anthropic-restricted`. */
export function isClaudeOnlyRoute(providerID: string | undefined): boolean {
  return providerID !== undefined && CLAUDE_ONLY_PROVIDERS.has(providerID)
}

/** The loaner tier a provider stands for: `prioritized`, `unrestricted`, or undefined for every other provider. */
export function loanerTier(providerID: string | undefined): string | undefined {
  return providerID === undefined ? undefined : FAMILY_ROUTE.exec(providerID)?.[2]
}

/** The plain provider behind a plain or tier provider; undefined for one a tier cannot stand in for. */
export function plainProvider(providerID: string): string | undefined {
  return FAMILY_ROUTE.exec(providerID)?.[1]
}

export function providerOnTier(plain: string, tier: string | undefined): string {
  return tier === undefined ? plain : `${plain}-${tier}`
}

/** Whether a provider reaches Anthropic's own Claude models, through whichever accounts. */
export function isClaudeProvider(providerID: string | undefined): boolean {
  return providerID !== undefined && (isClaudeOnlyRoute(providerID) || plainProvider(providerID) === "anthropic")
}

/**
 * Whether a provider names accounts of its own for Claude or ChatGPT work: cybersec, restricted, or one pinned account.
 * Plain and tier providers do not; they differ only in how far they open the shared pool.
 */
export function isAccountRoute(providerID: string): boolean {
  return /^(?:anthropic|openai)-/.test(providerID) && loanerTier(providerID) === undefined
}

/** Whether children of a parent on this model inherit its provider or its tier. */
export function inheritsProvider(model: { readonly providerID?: string } | undefined): boolean {
  return isClaudeOnlyRoute(model?.providerID) || loanerTier(model?.providerID) !== undefined
}

/** Where a child on `childProviderID` belongs under this parent; undefined when it stays where it is. */
function inheritedProvider(parentProviderID: string, childProviderID: string): string | undefined {
  if (isClaudeOnlyRoute(parentProviderID)) return childProviderID === "anthropic" ? parentProviderID : undefined
  const tier = loanerTier(parentProviderID)
  return tier !== undefined && plainProvider(childProviderID) === childProviderID ? providerOnTier(childProviderID, tier) : undefined
}

const logPrefix = (target: string) => (isClaudeOnlyRoute(target) ? "[cybersec]" : "[loaner-tier]")

/** The child's model, moved to the parent's provider or tier when the engine lists it there. */
export function inheritProviderModel<T extends ModelRef>(
  parent: ModelRef | undefined,
  child: T | undefined,
  context: InheritanceContext,
): T | undefined {
  const target = child && parent && inheritedProvider(parent.providerID, child.providerID)
  if (!child || !target) return child
  const fields = { sessionID: context.sessionID, agent: context.agent, model: `${child.providerID}/${child.modelID}` }
  if (!context.listed(child.modelID, target)) {
    log(`${logPrefix(target)} child kept on ${child.providerID}: model not listed under ${target}`, fields)
    return child
  }
  log(`${logPrefix(target)} child moved to ${target}`, fields)
  return { ...child, providerID: target }
}

/**
 * The child's fallback chain on the parent's provider or tier, entry by entry. An entry whose model is not listed there
 * keeps its provider, logged. Nobody picked the tier of an entry that only followed the parent (`inheritedTier`), so it
 * leaves that tier once the parent has; one whose provider somebody configured stays. An unknown parent counts as plain.
 */
export function inheritProviderFallbackChain(
  parent: ModelRef | undefined,
  chain: FallbackEntry[] | undefined,
  context: InheritanceContext,
): FallbackEntry[] | undefined {
  if (!chain) return chain
  const tier = loanerTier(parent?.providerID)
  const placed = chain.map((entry): FallbackEntry => {
    const own = entry.inheritedTier === undefined || entry.inheritedTier === tier ? entry : withoutInheritedTier(entry)
    const providers = own.providers.map((provider) => {
      const target = parent && inheritedProvider(parent.providerID, provider)
      if (!target) return provider
      if (context.listed(own.model, target)) return target
      log(`${logPrefix(target)} fallback entry kept on ${provider}: model not listed under ${target}`, {
        sessionID: context.sessionID,
        agent: context.agent,
        model: own.model,
      })
      return provider
    })
    if (providers.every((provider, index) => provider === own.providers[index])) return own
    return { ...own, providers: [...new Set(providers)], ...(tier ? { inheritedTier: tier } : {}) }
  })
  return placed.every((entry, index) => entry === chain[index]) ? chain : placed
}

/** The entry on the plain providers it had before it followed a parent onto a tier. */
function withoutInheritedTier({ inheritedTier, ...entry }: FallbackEntry): FallbackEntry {
  const providers = entry.providers.map((provider) =>
    loanerTier(provider) === inheritedTier ? (plainProvider(provider) ?? provider) : provider,
  )
  return { ...entry, providers: [...new Set(providers)] }
}

/** What the parent is told when `child` could not follow it onto a loaner tier; undefined when it did or had nothing to follow. */
export function unlistedModelNote(
  parent: ModelRef | undefined,
  child: ModelRef | undefined,
  placed: ModelRef | undefined,
): string | undefined {
  if (!child || placed !== child || loanerTier(parent?.providerID) === undefined) return undefined
  const target = parent && inheritedProvider(parent.providerID, child.providerID)
  return target && keptPlainNote(child, target)
}

export function keptPlainNote(child: ModelRef, target: string): string {
  return `Model ${child.providerID}/${child.modelID} is not listed under ${target}, so this child runs on plain ${child.providerID}: on other accounts than this session, where it can park on its own.`
}

export function withNote(result: string, note: string | undefined): string {
  return note ? `${result}\n\n${note}` : result
}
