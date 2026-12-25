import { describe, expect, test, beforeEach, spyOn, setDefaultTimeout } from "bun:test"

// Set in-file, never via preload: bun applies a preload setDefaultTimeout only to the FIRST test
// file of a run, so every later file silently reverts to the built-in 5000ms. This suite timed out
// at exactly 5000ms on a loaded windows runner while its work is event-driven, not slow.
setDefaultTimeout(30_000)
import * as sessionStateModule from "../features/claude-code-session-state"
import { markUltraworkMessage, type UltraworkMessageMode } from "../hooks/keyword-detector/ultrawork-message"
import { ProviderPinRegistry } from "../shared/provider-pin-registry"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"

let resolveUltraworkOverride: (typeof import("./ultrawork-model-override"))["resolveUltraworkOverride"]
let detectUltrawork: (typeof import("./ultrawork-model-override"))["detectUltrawork"]
let applyUltraworkModelOverrideOnMessage: (typeof import("./ultrawork-model-override"))["applyUltraworkModelOverrideOnMessage"]

async function importFreshUltraworkModelOverrideModule(): Promise<typeof import("./ultrawork-model-override")> {
  return import(`./ultrawork-model-override?test=${Date.now()}-${Math.random()}`)
}

async function loadFreshUltraworkModelOverrideModule(): Promise<void> {
  ;({ resolveUltraworkOverride, detectUltrawork, applyUltraworkModelOverrideOnMessage } =
    await importFreshUltraworkModelOverrideModule())
}

describe("detectUltrawork", () => {
  beforeEach(async () => {
    await loadFreshUltraworkModelOverrideModule()
  })

  test("should detect ultrawork keyword", () => {
    expect(detectUltrawork("ultrawork do something")).toBe(true)
  })

  test("should detect ulw keyword", () => {
    expect(detectUltrawork("ulw fix the bug")).toBe(true)
  })

  test("should be case insensitive", () => {
    expect(detectUltrawork("ULTRAWORK do something")).toBe(true)
  })

  test("should not detect in code blocks", () => {
    const textWithCodeBlock = ["check this:", "```", "ultrawork mode", "```"].join("\n")
    expect(detectUltrawork(textWithCodeBlock)).toBe(false)
  })

  test("should not detect in inline code", () => {
    expect(detectUltrawork("the `ultrawork` mode is cool")).toBe(false)
  })

  test.each([
    "use ulw-plan first",
    "load the ulw-research skill",
    "ulw-loop",
    "ulw-execute this",
    "ulw-plan으로 계획 세워줘",
  ])("should not detect a ulw-* skill name: %s", (prompt) => {
    expect(detectUltrawork(prompt)).toBe(false)
  })

  test.each(["ulw로 해줘", "이거 ulw", "ulw ulw-plan"])(
    "should detect bare ulw next to Korean or a skill name: %s",
    (prompt) => {
      expect(detectUltrawork(prompt)).toBe(true)
    },
  )

  test("should not detect when keyword absent", () => {
    expect(detectUltrawork("just do something normal")).toBe(false)
  })
})

describe("resolveUltraworkOverride", () => {
  beforeEach(async () => {
    await loadFreshUltraworkModelOverrideModule()
  })

  function createOutput(text: string, agentName?: string) {
    return {
      message: {
        ...(agentName ? { agent: agentName } : {}),
      } as Record<string, unknown>,
      parts: [{ type: "text", text }],
    }
  }

  function createConfig(agentName: string, ultrawork: { model?: string; reasoning?: string; variant?: string }) {
    return unsafeTestValue<Parameters<typeof resolveUltraworkOverride>[0]>({
      agents: {
        [agentName]: { ultrawork },
      },
    })
  }

  test("should resolve override when ultrawork keyword detected", () => {
    //#given
    const config = createConfig("sisyphus", { model: "anthropic/claude-opus-4-7", variant: "max" })
    const output = createOutput("ultrawork do something")

    //#when
    const result = resolveUltraworkOverride(config, "sisyphus", output)

    //#then
    expect(result).toEqual({ providerID: "anthropic", modelID: "claude-opus-4-7", variant: "max" })
  })

  test("should return null for a session pinned to a provider by look_at or task", () => {
    //#given
    const config = createConfig("sisyphus-junior", { model: "anthropic/claude-opus-4-7", variant: "max" })
    const output = createOutput("ultrawork do something")
    ProviderPinRegistry.register("ses_provider_pinned", "openai")

    //#when
    const result = resolveUltraworkOverride(config, "sisyphus-junior", output, "ses_provider_pinned")
    ProviderPinRegistry.remove("ses_provider_pinned")

    //#then
    expect(result).toBeNull()
  })

  test("should return null when no keyword detected", () => {
    //#given
    const config = createConfig("sisyphus", { model: "anthropic/claude-opus-4-7" })
    const output = createOutput("just do something normal")

    //#when
    const result = resolveUltraworkOverride(config, "sisyphus", output)

    //#then
    expect(result).toBeNull()
  })

  test("should return null for a slash command that names the keyword, as the keyword detector skips it too", () => {
    const config = createConfig("sisyphus", { variant: "max" })
    expect(resolveUltraworkOverride(config, "sisyphus", createOutput("/review the ultrawork docs"))).toBeNull()
  })

  test("should return null when agent name is undefined", () => {
    //#given
    const config = createConfig("sisyphus", { model: "anthropic/claude-opus-4-7" })
    const output = createOutput("ultrawork do something")

    //#when
    const result = resolveUltraworkOverride(config, undefined, output)

    //#then
    expect(result).toBeNull()
  })

  test("should use message.agent when input agent is undefined", () => {
    //#given
    const config = createConfig("sisyphus", { model: "anthropic/claude-opus-4-7" })
    const output = createOutput("ultrawork do something", "sisyphus")

    //#when
    const result = resolveUltraworkOverride(config, undefined, output)

    //#then
    expect(result).toEqual({ providerID: "anthropic", modelID: "claude-opus-4-7", variant: undefined })
  })

  test("should return null when agents config is missing", () => {
    //#given
    const config = {} as Parameters<typeof resolveUltraworkOverride>[0]
    const output = createOutput("ultrawork do something")

    //#when
    const result = resolveUltraworkOverride(config, "sisyphus", output)

    //#then
    expect(result).toBeNull()
  })

  test("should return null when agent has no ultrawork config", () => {
    //#given
    const config = unsafeTestValue<Parameters<typeof resolveUltraworkOverride>[0]>({
      agents: { sisyphus: { model: "anthropic/claude-sonnet-4-6" } },
    })
    const output = createOutput("ultrawork do something")

    //#when
    const result = resolveUltraworkOverride(config, "sisyphus", output)

    //#then
    expect(result).toBeNull()
  })

  test("should resolve variant-only override when ultrawork.model is not set", () => {
    //#given
    const config = createConfig("sisyphus", { variant: "max" })
    const output = createOutput("ultrawork do something")

    //#when
    const result = resolveUltraworkOverride(config, "sisyphus", output)

    //#then
    expect(result).toEqual({ variant: "max" })
  })

  test.each([
    ["alone", { reasoning: "max" }, { variant: "max" }],
    ["over the deprecated variant", { reasoning: "max", variant: "low" }, { variant: "max" }],
    [
      "with a model",
      { model: "anthropic/claude-opus-4-7", reasoning: "max" },
      { providerID: "anthropic", modelID: "claude-opus-4-7", variant: "max" },
    ],
  ])("should take the effort from the documented reasoning key %s", (_name, ultrawork, expected) => {
    expect(
      resolveUltraworkOverride(createConfig("sisyphus", ultrawork), "sisyphus", createOutput("ultrawork do something")),
    ).toEqual(expected)
  })

  test("should handle model string with multiple slashes", () => {
    //#given
    const config = createConfig("sisyphus", { model: "openai/gpt-5.5/codex" })
    const output = createOutput("ultrawork do something")

    //#when
    const result = resolveUltraworkOverride(config, "sisyphus", output)

    //#then
    expect(result).toEqual({ providerID: "openai", modelID: "gpt-5.5/codex", variant: undefined })
  })

  test("should return null when model string has no slash", () => {
    //#given
    const config = createConfig("sisyphus", { model: "just-a-model" })
    const output = createOutput("ultrawork do something")

    //#when
    const result = resolveUltraworkOverride(config, "sisyphus", output)

    //#then
    expect(result).toBeNull()
  })

  test("should resolve display name to config key", () => {
    //#given
    const config = createConfig("sisyphus", { model: "anthropic/claude-opus-4-7", variant: "max" })
    const output = createOutput("ulw do something")

    //#when
    const result = resolveUltraworkOverride(config, "Sisyphus - Ultraworker", output)

    //#then
    expect(result).toEqual({ providerID: "anthropic", modelID: "claude-opus-4-7", variant: "max" })
  })

  test("should handle multiple text parts by joining them", () => {
    //#given
    const config = createConfig("sisyphus", { model: "anthropic/claude-opus-4-7" })
    const output = {
      message: {} as Record<string, unknown>,
      parts: [
        { type: "text", text: "hello " },
        { type: "image", text: undefined },
        { type: "text", text: "ultrawork now" },
      ],
    }

    //#when
    const result = resolveUltraworkOverride(config, "sisyphus", output)

    //#then
    expect(result).toEqual({ providerID: "anthropic", modelID: "claude-opus-4-7", variant: undefined })
  })

  test("should use session agent when input and message agents are undefined", () => {
    //#given
    const config = createConfig("sisyphus", { model: "anthropic/claude-opus-4-7", variant: "max" })
    const output = createOutput("ultrawork do something")
    const getSessionAgentSpy = spyOn(sessionStateModule, "getSessionAgent")
    getSessionAgentSpy.mockReturnValue("sisyphus")

    //#when
    const result = resolveUltraworkOverride(config, undefined, output, "ses_test")

    //#then
    expect(getSessionAgentSpy).toHaveBeenCalledWith("ses_test")
    expect(result).toEqual({ providerID: "anthropic", modelID: "claude-opus-4-7", variant: "max" })

    getSessionAgentSpy.mockRestore()
  })
})

describe("applyUltraworkModelOverrideOnMessage", () => {
  const OPUS = { providerID: "anthropic", modelID: "claude-opus-5-5" }
  const SOL = { providerID: "openai", modelID: "gpt-6.2-sol" }

  beforeEach(async () => {
    await loadFreshUltraworkModelOverrideModule()
  })

  function createClient(offered: Record<string, string[]>) {
    const all = Object.entries(offered).map(([route, variants]) => {
      const [id, model] = route.split("/")
      return { id, models: { [model!]: { variants: Object.fromEntries(variants.map((variant) => [variant, {}])) } } }
    })
    return { config: { providers: async () => ({ data: { providers: all } }) } }
  }

  type Run = {
    text?: string
    mode?: UltraworkMessageMode
    ultrawork: { model?: string; variant?: string }
    model?: { providerID: string; modelID: string; variant?: string }
    picked?: string
    offered?: Record<string, string[]>
    agent?: string
  }

  /** Runs the hook on one message and returns the model it leaves in it. */
  async function run({ text = "ulw do something", mode, ultrawork, model, picked, offered, agent = "sisyphus" }: Run) {
    const message: Record<string, unknown> = { id: "msg_123", ...(model && { model: { ...model } }) }
    if (mode) markUltraworkMessage(message, mode)
    const toasts: unknown[] = []
    await applyUltraworkModelOverrideOnMessage(
      unsafeTestValue<Parameters<typeof applyUltraworkModelOverrideOnMessage>[0]>({
        agents: { sisyphus: { ultrawork } },
      }),
      agent,
      { message, parts: [{ type: "text", text }] },
      { showToast: async (toast: unknown) => void toasts.push(toast) },
      "ses_ultrawork",
      offered && createClient(offered),
      picked,
    )
    return { model: message["model"], toasts: toasts.length }
  }

  const ALL = ["low", "medium", "high", "xhigh", "max"]
  const both = { "anthropic/claude-opus-5-5": ALL, "openai/gpt-6.2-sol": ALL }

  test("sets the model and the effort together in the message", async () => {
    const ultrawork = { model: "openai/gpt-6.2-sol", variant: "high" }
    expect(await run({ ultrawork, model: { ...OPUS, variant: "low" }, offered: both })).toEqual({
      model: { ...SOL, variant: "high" },
      toasts: 1,
    })
  })

  test("finds the agent's settings by its display name", async () => {
    const ultrawork = { variant: "max" }
    const { model } = await run({ ultrawork, model: OPUS, offered: both, agent: "Sisyphus - Ultraworker" })
    expect(model).toEqual({ ...OPUS, variant: "max" })
  })

  test("leaves a message without the keyword alone", async () => {
    const ultrawork = { model: "openai/gpt-6.2-sol", variant: "high" }
    expect(await run({ text: "do something", ultrawork, model: OPUS, offered: both })).toEqual({
      model: OPUS,
      toasts: 0,
    })
  })

  test.each([
    ["the catalog can't be read", undefined],
    ["the model doesn't offer it", { "openai/gpt-6.2-sol": ["low"] }],
    ["only another provider offers it", { "openai-fast/gpt-6.2-sol": ALL }],
  ])("switches the model without the configured effort when %s", async (_name, offered) => {
    const ultrawork = { model: "openai/gpt-6.2-sol", variant: "high" }
    expect((await run({ ultrawork, model: { ...OPUS, variant: "low" }, offered })).model).toEqual(SOL)
  })

  // The effort in the message without a pick is the agent's own, which the settings for ultrawork replace either way.
  test.each<[string, Run["mode"], string | undefined, string, string]>([
    ["nothing picked, raised", "asked", undefined, "max", "max"],
    ["nothing picked, lowered", "asked", undefined, "low", "low"],
    ["nothing picked, mode goes on", "replayed", undefined, "max", "max"],
    ["Default picked", "asked", "default", "max", "max"],
    ["a lower pick is raised", "asked", "low", "high", "high"],
    ["a higher pick stays", "asked", "max", "high", "max"],
    ["a higher pick stays while the mode goes on", "replayed", "max", "high", "max"],
    ["a lower pick stays while the mode goes on", "replayed", "low", "high", "low"],
    ["a pick that can't be compared stays", "asked", "thinking", "max", "thinking"],
    ["a configured effort that can't be compared changes nothing", "asked", "low", "thinking", "low"],
    ["none counts as off", "asked", "none", "low", "low"],
  ])("same model, %s", async (_name, mode, picked, configured, expected) => {
    const { model } = await run({
      mode,
      picked,
      ultrawork: { variant: configured },
      model: { ...OPUS, variant: picked && picked !== "default" ? picked : "medium" },
      offered: { "anthropic/claude-opus-5-5": [...ALL, "none", "thinking"] },
    })
    expect(model).toEqual({ ...OPUS, variant: expected })
  })

  test.each<[string, Run["mode"], string, string | undefined, string[], string | undefined]>([
    ["a lower pick is raised", "asked", "low", "high", ALL, "high"],
    ["a higher pick goes along", "asked", "max", "low", ALL, "max"],
    ["a pick goes along without a configured effort", "asked", "medium", undefined, ALL, "medium"],
    ["a pick it doesn't offer takes the next higher one", "asked", "medium", "low", ["low", "high", "max"], "high"],
    ["a pick goes along while the mode goes on", "replayed", "low", "high", ALL, "low"],
    ["it offers nothing as high as the pick", "asked", "max", "high", ["low", "high"], undefined],
    ["it can't take the pick while the mode goes on", "replayed", "medium", "high", ["low", "high"], undefined],
    ["the pick can't be compared", "asked", "thinking", "high", ALL, undefined],
    ["both know a pick that can't be compared", "asked", "thinking", "thinking", ["thinking"], undefined],
    ["both know it while the mode goes on", "replayed", "thinking", undefined, ["thinking"], undefined],
    ["it offers no efforts", "asked", "low", "high", [], undefined],
  ])("another model, %s", async (_name, mode, picked, configured, offered, expected) => {
    const { model } = await run({
      mode,
      picked,
      ultrawork: { model: "openai/gpt-6.2-sol", variant: configured },
      model: { ...OPUS, variant: picked },
      offered: { "openai/gpt-6.2-sol": offered },
    })
    // Without an effort at least as high as the pick the message keeps its own model.
    expect(model).toEqual(expected === undefined ? { ...OPUS, variant: picked } : { ...SOL, variant: expected })
  })
})
