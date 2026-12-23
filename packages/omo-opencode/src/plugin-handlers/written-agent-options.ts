import type { AgentOverrides, OhMyOpenCodeConfig } from "../config"
import { getAgentListDisplayName } from "../shared/agent-display-names"

/** The provider settings a user wrote on an agent, and the provider of the model the agent is configured with. */
export interface WrittenAgentOptions {
  readonly providerID: string
  readonly options: Readonly<Record<string, unknown>>
}

const writtenByConfig = new WeakMap<OhMyOpenCodeConfig, ReadonlyMap<string, WrittenAgentOptions>>()

/** What a user wrote on the agent OpenCode calls `agentName`; undefined without such settings or a configured model. */
export function writtenAgentOptions(config: OhMyOpenCodeConfig, agentName: string): WrittenAgentOptions | undefined {
  return writtenByConfig.get(config)?.get(agentName)
}

/**
 * Puts the provider settings a user wrote on an agent into the agent's `options`, the only place OpenCode
 * reads them from on an agent a plugin adds: it moves unknown agent keys there only while it parses config
 * files. What OmO itself sets on an agent stays as it is, so nothing changes for an agent without such settings.
 */
export function applyWrittenAgentOptions(
  agents: Record<string, unknown>,
  config: OhMyOpenCodeConfig,
): Record<string, unknown> {
  const result = { ...agents }
  const writtenByAgent = new Map<string, WrittenAgentOptions>()
  for (const [key, override] of Object.entries(config.agents ?? {})) {
    const agent = result[key]
    if (!override || typeof agent !== "object" || agent === null) continue
    const options = writtenOptions(override)
    if (Object.keys(options).length === 0) continue
    result[key] = { ...agent, options: { ...Reflect.get(agent, "options"), ...options } }

    const model: unknown = Reflect.get(agent, "model")
    if (typeof model !== "string" || !model.includes("/")) continue
    const written = { providerID: model.slice(0, model.indexOf("/")), options }
    writtenByAgent.set(key, written)
    writtenByAgent.set(getAgentListDisplayName(key, config.agents), written)
  }
  writtenByConfig.set(config, writtenByAgent)
  return result
}

function writtenOptions(override: NonNullable<AgentOverrides[keyof AgentOverrides]>): Record<string, unknown> {
  const { provider_options, providerOptions, thinking, reasoningEffort, textVerbosity, maxTokens } = override
  return {
    ...provider_options,
    ...providerOptions,
    ...(thinking === undefined ? {} : { thinking }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(textVerbosity === undefined ? {} : { textVerbosity }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
  }
}
