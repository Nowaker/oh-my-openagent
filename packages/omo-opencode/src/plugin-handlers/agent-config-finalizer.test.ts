import { afterEach, describe, expect, test } from "bun:test"
import {
  isAgentRegistered,
  registerAgentName,
  _resetForTesting as resetSessionStateForTesting,
} from "../features/claude-code-session-state"
import type { OhMyOpenCodeConfig } from "../config"
import { finalizeAgentConfig } from "./agent-config-finalizer"
import { writtenAgentOptions } from "./written-agent-options"

function createPluginConfig(): OhMyOpenCodeConfig {
  return {
    sisyphus_agent: {
      planner_enabled: false,
    },
  }
}

describe("finalizeAgentConfig", () => {
  afterEach(() => {
    resetSessionStateForTesting()
  })

  test("does not throw or keep stale registrations when config.agent is absent", () => {
    // given
    registerAgentName("stale-agent")

    // when
    const result = finalizeAgentConfig({
      config: {},
      pluginConfig: createPluginConfig(),
      configuredDefaultAgent: undefined,
    })

    // then
    expect(result).toEqual({})
    expect(isAgentRegistered("stale-agent")).toBe(false)
  })

  test("#given provider settings written on one agent #when agents are finalized #then only that agent carries them in options", () => {
    const thinking = { type: "enabled" as const, budgetTokens: 9000 }

    const pluginConfig: OhMyOpenCodeConfig = {
      ...createPluginConfig(),
      agents: {
        oracle: { provider_options: { thinking }, providerOptions: { serviceTier: "flex" }, maxTokens: 7777 },
        momus: { model: "a/b", temperature: 0.2 },
        hephaestus: { displayName: "Smith", reasoningEffort: "high" },
        metis: { textVerbosity: "low" },
      },
    }
    const result = finalizeAgentConfig({
      config: {
        agent: {
          oracle: { model: "a/b", thinking: { type: "enabled" } },
          momus: { model: "a/b" },
          hephaestus: { model: "openai/gpt" },
        },
      },
      pluginConfig,
      configuredDefaultAgent: undefined,
    })

    const optionsByAgent = Object.entries(result).map(([name, agent]) => [
      name.split(" ")[0],
      Reflect.get(Object(agent), "options"),
    ])
    expect(Object.fromEntries(optionsByAgent)).toEqual({
      oracle: { thinking, serviceTier: "flex", maxTokens: 7777 },
      Momus: undefined,
      Smith: { reasoningEffort: "high" },
    })
    expect(["oracle", "Smith", "momus"].map((name) => writtenAgentOptions(pluginConfig, name)?.providerID)).toEqual([
      "a",
      "openai",
      undefined,
    ])
  })
})
