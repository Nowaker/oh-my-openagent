import { describe, expect, test } from "bun:test"
import { buildFallbackBody, isAgentNotFoundError } from "./fallback-agent"

describe("the background agent's fallback agent", () => {
  test("identifies agent-name failures across supported error shapes", () => {
    const errorPayloads: readonly unknown[] = [
      'Agent not found: "Sisyphus-Junior"',
      new Error("agent.name must be one of the configured agents"),
      { message: "agent.name validation failed" },
    ]

    const results = errorPayloads.map((payload) => isAgentNotFoundError(payload))

    expect(results).toEqual([true, true, true])
    expect(isAgentNotFoundError(new Error("Connection timeout"))).toBe(false)
  })

  test("rebuilds fallback tools while preserving prompt payload fields", () => {
    const originalBody = {
      agent: "Sisyphus-Junior",
      model: { providerID: "anthropic", modelID: "claude-sonnet-4-6" },
      parts: [{ type: "text" as const, text: "Do work" }],
      tools: { task: true, read: true },
    }

    const fallbackBody = buildFallbackBody(originalBody, "general", {
      includeTeamToolDenylist: false,
    })

    expect(fallbackBody).toEqual({
      ...originalBody,
      agent: "general",
      tools: {
        task: false,
        call_omo_agent: true,
        question: false,
      },
    })
  })
})
