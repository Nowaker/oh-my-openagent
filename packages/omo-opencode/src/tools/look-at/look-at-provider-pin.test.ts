import { describe, expect, test } from "bun:test"
import type { ToolContext } from "@opencode-ai/plugin/tool"
import type { ProviderModelsConfig } from "../../config/schema/provider-models"
import { ProviderPinRegistry } from "../../shared/provider-pin-registry"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { createLookAt } from "./tools"

type PromptBody = { model?: unknown; variant?: string }

const toolContext: ToolContext = {
  sessionID: "parent-session",
  messageID: "parent-message",
  agent: "sisyphus",
  directory: "/project",
  worktree: "/project",
  abort: new AbortController().signal,
  metadata: () => {},
  ask: async () => {},
}

const PROVIDER_MODELS: ProviderModelsConfig = {
  openai: { agents: { "multimodal-looker": { model: "openai/gpt-6.1-sol", variant: "low" } } },
  anthropic: { categories: { quick: { model: "anthropic/claude-haiku-5-5" } } },
}

const SOL = { variants: { high: {} }, capabilities: { input: { text: true, image: true, pdf: false } } }

function createHarness(options?: { providerModels?: ProviderModelsConfig }, parentProvider = "anthropic") {
  const bodies: PromptBody[] = []
  const pinnedDuringPrompt: Array<string | undefined> = []
  const sessionID = `ses_look_${bodies.length}_${Math.random().toString(36).slice(2)}`
  const tool = createLookAt(
    unsafeTestValue({
      client: {
        app: {
          agents: async () => ({
            data: [
              {
                name: "multimodal-looker",
                mode: "subagent",
                model: { providerID: "anthropic", modelID: "claude-opus-5-5" },
              },
            ],
          }),
        },
        config: {
          providers: async () => ({
            data: {
              providers: [
                { id: "openai", models: { "gpt-6.2-sol": SOL, "gpt-6.2-new": { variants: { high: {} } } } },
                { id: "openai-prioritized", models: { "gpt-6.2-sol": SOL } },
                { id: "anthropic-unrestricted", models: { "claude-opus-5-5": {} } },
                { id: "openai-unrestricted", models: { "gpt-6.1-sol": {} } },
              ],
            },
          }),
        },
        session: {
          message: async () => ({
            data: { info: { id: "parent-message", role: "assistant", providerID: parentProvider, modelID: "claude-opus-5-5" } },
          }),
          get: async () => ({ data: { directory: "/project" } }),
          create: async () => ({ data: { id: sessionID } }),
          prompt: async (input: { body: PromptBody }) => {
            bodies.push(input.body)
            pinnedDuringPrompt.push(ProviderPinRegistry.get(sessionID))
            return { data: {} }
          },
          messages: async () => ({
            data: [{ info: { role: "assistant", time: { created: 1 } }, parts: [{ type: "text", text: "a cat" }] }],
          }),
        },
      },
      directory: "/project",
    }),
    options,
  )
  return { tool, bodies, pinnedDuringPrompt, sessionID }
}

describe("look_at provider override", () => {
  test("#given provider omitted #then the prompt body is identical with and without pin sets", async () => {
    // given
    const plain = createHarness()
    const pinned = createHarness({ providerModels: PROVIDER_MODELS })

    // when
    await plain.tool.execute({ file_path: "/test/cat.png", goal: "what is it" }, toolContext)
    await pinned.tool.execute({ file_path: "/test/cat.png", goal: "what is it" }, toolContext)

    // then
    expect(JSON.stringify(pinned.bodies)).toBe(JSON.stringify(plain.bodies))
    expect(plain.bodies[0]?.model).toEqual({ providerID: "anthropic", modelID: "claude-opus-5-5" })
    expect(Object.keys(plain.tool.args)).not.toContain("provider")
    expect(Object.keys(pinned.tool.args)).toContain("provider")
  })

  test("#given provider openai #then multimodal-looker runs on the openai pin and the child is pinned while it runs", async () => {
    // given
    const harness = createHarness({ providerModels: PROVIDER_MODELS })

    // when
    const result = await harness.tool.execute(
      unsafeTestValue({ file_path: "/test/cat.png", goal: "what is it", provider: "openai" }),
      toolContext,
    )

    // then
    expect(result).toBe("a cat")
    expect(harness.bodies[0]?.model).toEqual({ providerID: "openai", modelID: "gpt-6.1-sol" })
    expect(harness.bodies[0]?.variant).toBe("low")
    expect(harness.pinnedDuringPrompt).toEqual(["openai"])
    expect(ProviderPinRegistry.get(harness.sessionID)).toBeUndefined()
  })

  test("#given provider anthropic without a multimodal-looker pin #then it fails naming the key and sends nothing", async () => {
    // given
    const harness = createHarness({ providerModels: PROVIDER_MODELS })

    // when
    const result = await harness.tool.execute(
      unsafeTestValue({ file_path: "/test/cat.png", goal: "what is it", provider: "anthropic" }),
      toolContext,
    )

    // then
    expect(harness.bodies).toHaveLength(0)
    expect(result).toContain('provider "anthropic"')
    expect(result).toContain('agent "multimodal-looker"')
    expect(result).toContain("provider_models.anthropic.agents.multimodal-looker")
  })
})

describe("look_at with a model picked for multimodal-looker", () => {
  const look = async (resolve: () => Promise<unknown>, providerID = "anthropic", args: object = {}) => {
    const harness = createHarness({ providerModels: PROVIDER_MODELS }, providerID)
    const asked: unknown[] = []
    const result = await harness.tool.execute(
      unsafeTestValue({ file_path: "/test/cat.png", goal: "what is it", ...args }),
      unsafeTestValue({
        ...toolContext,
        taskModelDefault: {
          version: 2,
          resolve: (target: unknown) => {
            asked.push(target)
            return resolve()
          },
        },
      }),
    )
    return { ...harness, asked, result }
  }
  const pick = async () => ({ model: "openai/gpt-6.2-sol", variant: "high" })
  const SETTING = { providerID: "anthropic", modelID: "claude-opus-5-5" }

  test.each(["openai", "openai-prioritized"])("runs on the pick on %s", async (providerID) => {
    const { tool, bodies, asked, result } = await look(async () => ({
      model: `${providerID}/gpt-6.2-sol`,
      variant: "high",
    }))
    expect(tool).toMatchObject({ taskModelDefault: 2 })
    expect(asked).toEqual([{ kind: "agent", name: "multimodal-looker" }])
    expect(bodies[0]).toMatchObject({ model: { providerID, modelID: "gpt-6.2-sol" }, variant: "high" })
    expect(result).toBe("a cat")
  })

  test("stays on the provider it was picked on under a parent on a loaner tier", async () => {
    const { bodies, result } = await look(pick, "anthropic-prioritized")
    expect(bodies[0]?.model).toEqual({ providerID: "openai", modelID: "gpt-6.2-sol" })
    expect(result).toBe("a cat")
  })

  test("runs on its setting and says so when the pick cannot be used", async () => {
    const { bodies, result } = await look(() => Promise.reject(new Error("database is locked")))
    expect(bodies[0]?.model).toEqual({ providerID: "anthropic", modelID: "claude-opus-5-5" })
    expect(result).toStartWith("a cat\n\n")
    expect(result).toContain("database is locked")
  })

  test.each([
    ["the pick cannot read a PDF", "openai/gpt-6.2-sol", ["/test/report.pdf"], "cannot read pdf input"],
    ["it can read one of two files", "openai/gpt-6.2-sol", ["/test/cat.png", "/test/report.pdf"], "cannot read pdf input"],
    ["nothing says what it can read", "openai/gpt-6.2-new", ["/test/cat.png"], "could not be found out"],
  ])("runs on its setting and says so when %s", async (_name, model, file_paths, reason) => {
    const { bodies, result } = await look(async () => ({ model, variant: "high" }), "anthropic", {
      file_path: undefined,
      file_paths,
    })
    expect(bodies.map((body) => body.model)).toEqual([SETTING])
    expect(result).toContain(`${model} high, was not used: `)
    expect(result).toContain(reason)
  })

  test("runs on the pick for a file every model gets as text", async () => {
    const { bodies } = await look(async () => ({ model: "openai/gpt-6.2-new", variant: "high" }), "anthropic", {
      file_path: "/test/notes.txt",
    })
    expect(bodies[0]?.model).toEqual({ providerID: "openai", modelID: "gpt-6.2-new" })
  })

  test("doesn't ask with a provider, and leaves its pin alone whatever the file is", async () => {
    const { asked, bodies } = await look(pick, "anthropic", { provider: "openai", file_path: "/test/report.pdf" })
    expect(asked).toEqual([])
    expect(bodies[0]?.model).toEqual({ providerID: "openai", modelID: "gpt-6.1-sol" })
  })

  test("keeps a parent's cybersec route, whatever is picked", async () => {
    const { bodies, result } = await look(pick, "anthropic-cybersec")
    expect(bodies[0]?.model).toEqual(SETTING)
    expect(result).toBe("a cat")
  })
})

describe("look_at under a parent on a loaner tier", () => {
  test("the registered model runs on the parent's tier", async () => {
    const harness = createHarness(undefined, "openai-unrestricted")
    await harness.tool.execute({ file_path: "/test/cat.png", goal: "what is it" }, toolContext)
    expect(harness.bodies[0]?.model).toEqual({ providerID: "anthropic-unrestricted", modelID: "claude-opus-5-5" })
  })

  test("a provider pin keeps its model and variant and moves to the tier", async () => {
    const harness = createHarness({ providerModels: PROVIDER_MODELS }, "anthropic-unrestricted")
    await harness.tool.execute(
      unsafeTestValue({ file_path: "/test/cat.png", goal: "what is it", provider: "openai" }),
      toolContext,
    )
    expect(harness.bodies[0]).toMatchObject({ model: { providerID: "openai-unrestricted", modelID: "gpt-6.1-sol" }, variant: "low" })
  })
})
