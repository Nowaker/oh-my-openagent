import { afterEach, describe, expect, it, spyOn } from "bun:test"
import * as logger from "./logger"
import { inheritProviderFallbackChain, inheritProviderModel } from "./provider-inheritance"

const CYBER_PARENT = { providerID: "anthropic-cybersec", modelID: "claude-opus-5-5" }
const listed = (modelID: string) => ["claude-opus-5-5", "claude-sonnet-5-5"].includes(modelID)
const context = { sessionID: "ses_parent", agent: "explore", listed }

afterEach(() => {
  ;(logger.log as unknown as { mockRestore?: () => void }).mockRestore?.()
})

describe("inheritProviderModel", () => {
  it("moves an anthropic child of a cybersec parent onto anthropic-cybersec, keeping its settings", () => {
    const child = { providerID: "anthropic", modelID: "claude-sonnet-5-5", variant: "max" }
    expect(inheritProviderModel(CYBER_PARENT, child, context)).toEqual({ providerID: "anthropic-cybersec", modelID: "claude-sonnet-5-5", variant: "max" })
  })

  it("keeps anthropic and logs it when the model is not listed under anthropic-cybersec", () => {
    const logged: unknown[] = []
    spyOn(logger, "log").mockImplementation((message: string, data?: unknown) => {
      logged.push({ message, data })
    })
    const child = { providerID: "anthropic", modelID: "claude-haiku-5-5" }
    expect(inheritProviderModel(CYBER_PARENT, child, context)).toBe(child)
    expect(logged).toContainEqual({
      message: "[cybersec] child kept on anthropic: model not listed under anthropic-cybersec",
      data: { sessionID: "ses_parent", agent: "explore", model: "anthropic/claude-haiku-5-5" },
    })
  })

  it("leaves children of a parent not on cybersec, and children on other providers, alone", () => {
    const anthropicChild = { providerID: "anthropic", modelID: "claude-sonnet-5-5" }
    expect(inheritProviderModel({ providerID: "anthropic", modelID: "claude-opus-5-5" }, anthropicChild, context)).toBe(anthropicChild)
    expect(inheritProviderModel(undefined, anthropicChild, context)).toBe(anthropicChild)
    const gptChild = { providerID: "openai", modelID: "gpt-6.1-sol" }
    expect(inheritProviderModel(CYBER_PARENT, gptChild, context)).toBe(gptChild)
    expect(inheritProviderModel(CYBER_PARENT, undefined, context)).toBeUndefined()
  })
})

describe("inheritProviderFallbackChain", () => {
  it("swaps anthropic for anthropic-cybersec in listed entries only", () => {
    const chain = [
      { providers: ["anthropic", "github-copilot"], model: "claude-opus-5-5", variant: "max" },
      { providers: ["anthropic"], model: "claude-haiku-5-5" },
      { providers: ["openai"], model: "gpt-6.1-sol" },
    ]
    expect(inheritProviderFallbackChain(CYBER_PARENT, chain, context)).toEqual([
      { providers: ["anthropic-cybersec", "github-copilot"], model: "claude-opus-5-5", variant: "max" },
      { providers: ["anthropic"], model: "claude-haiku-5-5" },
      { providers: ["openai"], model: "gpt-6.1-sol" },
    ])
  })

  it("leaves the chain of a parent not on cybersec alone", () => {
    const chain = [{ providers: ["anthropic"], model: "claude-opus-5-5" }]
    expect(inheritProviderFallbackChain({ providerID: "anthropic", modelID: "claude-opus-5-5" }, chain, context)).toBe(chain)
  })
})

describe("anthropic-restricted parents", () => {
  const RESTRICTED_PARENT = { providerID: "anthropic-restricted", modelID: "claude-opus-5-5" }

  it("keep an anthropic child on anthropic-restricted, so it never spends a CVP account's allowance", () => {
    const child = { providerID: "anthropic", modelID: "claude-sonnet-5-5", variant: "max" }
    expect(inheritProviderModel(RESTRICTED_PARENT, child, context)).toEqual({ providerID: "anthropic-restricted", modelID: "claude-sonnet-5-5", variant: "max" })
  })

  it("swap anthropic for anthropic-restricted in listed fallback entries only", () => {
    const chain = [
      { providers: ["anthropic"], model: "claude-opus-5-5" },
      { providers: ["anthropic"], model: "claude-haiku-5-5" },
    ]
    expect(inheritProviderFallbackChain(RESTRICTED_PARENT, chain, context)).toEqual([
      { providers: ["anthropic-restricted"], model: "claude-opus-5-5" },
      { providers: ["anthropic"], model: "claude-haiku-5-5" },
    ])
  })
})

describe.each(["prioritized", "unrestricted"])("parents on the %s loaner tier", (tier) => {
  const engine = new Set([
    `anthropic-${tier}/claude-opus-5-5`,
    `openai-${tier}/gpt-6-luna-fast`,
    `openai-${tier}/gpt-6.2-sol`,
  ])
  const tierContext = {
    sessionID: "ses_parent",
    agent: "explore",
    listed: (modelID: string, providerID: string) => engine.has(`${providerID}/${modelID}`),
  }

  it.each(["anthropic", "openai"])("on %s keep children of either family on the tier, settings unchanged", (vendor) => {
    const parent = { providerID: `${vendor}-${tier}`, modelID: "any" }
    const claude = { providerID: "anthropic", modelID: "claude-opus-5-5", variant: "high" }
    const gpt = { providerID: "openai", modelID: "gpt-6-luna-fast", reasoningEffort: "low", temperature: 0.2 }
    expect(inheritProviderModel(parent, claude, tierContext)).toEqual({ ...claude, providerID: `anthropic-${tier}` })
    expect(inheritProviderModel(parent, gpt, tierContext)).toEqual({ ...gpt, providerID: `openai-${tier}` })
  })

  it("leave an unlisted model plain", () => {
    const child = { providerID: "openai", modelID: "gpt-7-unknown" }
    expect(inheritProviderModel({ providerID: `openai-${tier}`, modelID: "any" }, child, tierContext)).toBe(child)
  })

  it.each([
    "anthropic-prioritized",
    "openai-unrestricted",
    "anthropic-cybersec",
    "anthropic-restricted",
    "google",
    "anthropic-n-dh-p20",
  ])("never move a child already on %s", (providerID) => {
    const child = { providerID, modelID: "claude-opus-5-5" }
    const all = { ...tierContext, listed: () => true }
    expect(inheritProviderModel({ providerID: `openai-${tier}`, modelID: "any" }, child, all)).toBe(child)
  })

  it("move both families in the fallback chain, entry by entry", () => {
    const chain = [
      { providers: ["anthropic", "github-copilot"], model: "claude-opus-5-5", variant: "max" },
      { providers: ["openai"], model: "gpt-6.2-sol" },
      { providers: ["openai"], model: "gpt-7-unknown" },
      { providers: ["openai-prioritized"], model: "gpt-6.2-sol" },
    ]
    expect(inheritProviderFallbackChain({ providerID: `anthropic-${tier}`, modelID: "any" }, chain, tierContext)).toEqual([
      { providers: [`anthropic-${tier}`, "github-copilot"], model: "claude-opus-5-5", variant: "max", inheritedTier: tier },
      { providers: [`openai-${tier}`], model: "gpt-6.2-sol", inheritedTier: tier },
      { providers: ["openai"], model: "gpt-7-unknown" },
      { providers: ["openai-prioritized"], model: "gpt-6.2-sol" },
    ])
  })

  it("give the chain back as it was once the parent is off the tier, and keep it while the parent is unknown", () => {
    const chain = [
      { providers: ["anthropic", "github-copilot"], model: "claude-opus-5-5", variant: "max" },
      { providers: ["openai-prioritized"], model: "gpt-6.2-sol" },
    ]
    const placed = inheritProviderFallbackChain({ providerID: `openai-${tier}`, modelID: "any" }, chain, tierContext)
    expect(inheritProviderFallbackChain({ providerID: "openai", modelID: "any" }, placed, tierContext)).toEqual(chain)
    expect(inheritProviderFallbackChain(undefined, placed, tierContext)).toBe(placed)
    const unread = { ...tierContext, listed: () => false }
    expect(inheritProviderFallbackChain({ providerID: `openai-${tier}`, modelID: "any" }, placed, unread)).toBe(placed)
  })
})
