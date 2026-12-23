import type { AgentOverrides } from "../config/schema"

/**
 * Puts the provider settings a user wrote on an agent into the agent's `options`, the only place OpenCode
 * reads them from on an agent a plugin adds: it moves unknown agent keys there only while it parses config
 * files. What OmO itself sets on an agent stays as it is, so nothing changes for an agent without such settings.
 */
export function applyWrittenAgentOptions(
  agents: Record<string, unknown>,
  overrides: AgentOverrides | undefined,
): Record<string, unknown> {
  const result = { ...agents }
  for (const [name, override] of Object.entries(overrides ?? {})) {
    const agent = result[name]
    if (!override || typeof agent !== "object" || agent === null) continue
    const written = writtenOptions(override)
    if (Object.keys(written).length === 0) continue
    result[name] = { ...agent, options: { ...Reflect.get(agent, "options"), ...written } }
  }
  return result
}

function writtenOptions(override: NonNullable<AgentOverrides[keyof AgentOverrides]>): Record<string, unknown> {
  const { provider_options, providerOptions, thinking, textVerbosity, maxTokens } = override
  return {
    ...provider_options,
    ...providerOptions,
    ...(thinking === undefined ? {} : { thinking }),
    ...(textVerbosity === undefined ? {} : { textVerbosity }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
  }
}
