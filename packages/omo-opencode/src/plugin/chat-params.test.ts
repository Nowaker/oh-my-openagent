import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createChatParamsHandler, type ChatParamsOutput } from "./chat-params"
import * as dataPathModule from "../shared/data-path"
import * as sharedModule from "../shared"
import {
  clearSessionPromptParams,
  getSessionPromptParams,
  setSessionPromptParams,
} from "../shared/session-prompt-params-state"

describe("createChatParamsHandler", () => {
  let tempCacheRoot = ""
  let getCacheDirSpy: ReturnType<typeof spyOn>

  beforeEach(() => {
    tempCacheRoot = mkdtempSync(join(tmpdir(), "chat-params-cache-"))
    getCacheDirSpy = spyOn(dataPathModule, "getOmoOpenCodeCacheDir").mockReturnValue(
      join(tempCacheRoot, "oh-my-opencode"),
    )
    sharedModule.writeProviderModelsCache({ connected: [], models: {} })
  })

  afterEach(() => {
    clearSessionPromptParams("ses_chat_params")
    clearSessionPromptParams("ses_chat_params_temperature")
    sharedModule.writeProviderModelsCache({ connected: [], models: {} })
    getCacheDirSpy?.mockRestore()
    if (tempCacheRoot) {
      rmSync(tempCacheRoot, { recursive: true, force: true })
    }
  })

  test("applies stored prompt params for the session", async () => {
    //#given
    sharedModule.writeProviderModelsCache({
      connected: ["openai"],
      models: {
        openai: [
          {
            id: "gpt-5.4",
            name: "GPT-5.4",
            temperature: true,
            reasoning: true,
            variants: {
              low: {},
              high: {},
            },
            limit: { output: 128_000 },
          },
        ],
      },
    })

    setSessionPromptParams("ses_chat_params_temperature", {
      temperature: 0.4,
      topP: 0.7,
      maxOutputTokens: 4096,
      options: {
        reasoningEffort: "high",
        thinking: { type: "disabled" },
      },
    })

    const handler = createChatParamsHandler()

    const input = {
      sessionID: "ses_chat_params_temperature",
      agent: { name: "oracle" },
      model: { providerID: "openai", modelID: "gpt-5.4" },
      provider: { id: "openai" },
      message: {},
    }

    const output: ChatParamsOutput = {
      temperature: 0.1,
      topP: 1,
      topK: 1,
      options: { existing: true },
    }

    //#when
    await handler(input, output)

    //#then
    expect(output).toEqual({
      temperature: 0.4,
      topP: 0.7,
      topK: 1,
      maxOutputTokens: 4096,
      options: {
        existing: true,
        reasoningEffort: "high",
        thinking: { type: "disabled" },
      },
    })
    expect(getSessionPromptParams("ses_chat_params_temperature")).toEqual({
      temperature: 0.4,
      topP: 0.7,
      maxOutputTokens: 4096,
      options: {
        reasoningEffort: "high",
        thinking: { type: "disabled" },
      },
    })
  })

  test("drops gpt-5.4 temperature and clamps maxOutputTokens from bundled model capabilities", async () => {
    //#given
    setSessionPromptParams("ses_chat_params_temperature", {
      temperature: 0.7,
      maxOutputTokens: 200_000,
    })

    const handler = createChatParamsHandler()

    const input = {
      sessionID: "ses_chat_params_temperature",
      agent: { name: "oracle" },
      model: { providerID: "openai", modelID: "gpt-5.4" },
      provider: { id: "openai" },
      message: {},
    }

    const output: ChatParamsOutput = {
      temperature: 0.1,
      topP: 1,
      topK: 1,
      options: {},
    }

    //#when
    await handler(input, output)

    //#then
    expect(output).toEqual({
      topP: 1,
      topK: 1,
      maxOutputTokens: 128_000,
      options: {},
    })
  })

  test("drops unsupported reasoning settings from bundled model capabilities", async () => {
    //#given
    setSessionPromptParams("ses_chat_params", {
      temperature: 0.4,
      options: {
        reasoningEffort: "high",
        thinking: { type: "enabled", budgetTokens: 4096 },
      },
    })

    const handler = createChatParamsHandler()

    const input = {
      sessionID: "ses_chat_params",
      agent: { name: "oracle" },
      model: { providerID: "openai", modelID: "gpt-4.1" },
      provider: { id: "openai" },
      message: {},
    }

    const output = {
      temperature: 0.1,
      topP: 1,
      topK: 1,
      options: {},
    }

    //#when
    await handler(input, output)

    //#then
    expect(output).toEqual({
      temperature: 0.4,
      topP: 1,
      topK: 1,
      options: {},
    })
  })

  test("falls back to default maxOutputTokens when stored and compatibility tokens are non-positive", async () => {
    //#given
    const logSpy = spyOn(sharedModule, "log").mockImplementation(() => undefined)
    setSessionPromptParams("ses_chat_params", {
      maxOutputTokens: 0,
    })

    const handler = createChatParamsHandler()

    const input = {
      sessionID: "ses_chat_params",
      agent: { name: "oracle" },
      model: { providerID: "custom-provider", modelID: "custom-model" },
      provider: { id: "custom-provider" },
      message: {},
    }

    const output: ChatParamsOutput = {
      topP: 1,
      topK: 1,
      maxOutputTokens: 0,
      options: {},
    }

    //#when
    await handler(input, output)

    //#then
    expect(output.maxOutputTokens).toBe(4096)
    expect(logSpy).toHaveBeenCalledWith("[plugin] maxOutputTokens=0 is non-positive; using safe fallback 4096")

    logSpy.mockRestore()
  })

  test("uses safe fallback instead of model max when stored maxOutputTokens is non-positive", async () => {
    //#given
    setSessionPromptParams("ses_chat_params", {
      maxOutputTokens: -1,
    })

    const handler = createChatParamsHandler()

    const input = {
      sessionID: "ses_chat_params",
      agent: { name: "oracle" },
      model: { providerID: "openai", modelID: "gpt-5.4" },
      provider: { id: "openai" },
      message: {},
    }

    const output: ChatParamsOutput = {
      topP: 1,
      topK: 1,
      maxOutputTokens: -1,
      options: {},
    }

    //#when
    await handler(input, output)

    //#then
    expect(output.maxOutputTokens).toBe(4096)
  })

  test("applies stored params and live limits for the SDK provider context", async () => {
    //#given
    setSessionPromptParams("ses_chat_params", {
      temperature: 0.4,
      topP: 0.7,
      maxOutputTokens: 16_000,
      options: { thinking: { type: "enabled", budgetTokens: 4096 } },
    })
    const input = {
      sessionID: "ses_chat_params",
      agent: "oracle",
      model: {
        providerID: "custom-provider",
        id: "live-capability-model",
        capabilities: { temperature: false, reasoning: false },
        limit: { output: 8192 },
      },
      provider: { source: "config", info: { id: "custom-provider" }, options: {} },
      message: {},
    }
    const output: ChatParamsOutput = {
      temperature: 0.1,
      topP: 1,
      maxOutputTokens: 2048,
      options: { existing: true },
    }

    //#when
    await createChatParamsHandler()(input, output)

    //#then
    expect(output).toEqual({
      topP: 0.7,
      maxOutputTokens: 8192,
      options: { existing: true },
    })
  })

  test("prefers the live model over stale cached capabilities", async () => {
    //#given
    sharedModule.writeProviderModelsCache({
      connected: ["custom-provider"],
      models: {
        "custom-provider": [
          {
            id: "live-capability-model",
            temperature: false,
            reasoning: false,
            variants: { low: {} },
            limit: { output: 2048 },
          },
        ],
      },
    })
    const input = {
      sessionID: "ses_chat_params",
      agent: { name: "oracle" },
      model: {
        providerID: "custom-provider",
        id: "live-capability-model",
        capabilities: { temperature: true, reasoning: true },
        variants: { low: {}, high: {} },
        limit: { output: 8192 },
      },
      provider: { id: "custom-provider" },
      message: { variant: "high" },
    }
    const output: ChatParamsOutput = {
      temperature: 0.4,
      maxOutputTokens: 16_000,
      options: { thinking: { type: "enabled", budgetTokens: 4096 } },
    }

    //#when
    await createChatParamsHandler()(input, output)

    //#then
    expect(input.message.variant).toBe("high")
    expect(output).toEqual({
      temperature: 0.4,
      maxOutputTokens: 8192,
      options: { thinking: { type: "enabled", budgetTokens: 4096 } },
    })
  })
  test.each([
    {
      modelID: "claude-sonnet-5-6",
      thinking: { type: "enabled", budgetTokens: 32000 },
      sent: { type: "adaptive", display: "summarized" },
    },
    { modelID: "claude-sonnet-5-6", thinking: { type: "disabled" }, sent: undefined },
    { modelID: "claude-sonnet-5", thinking: { type: "disabled" }, sent: { type: "disabled" } },
    { modelID: "claude-sonnet-5-6", thinking: { type: "adaptive" }, sent: { type: "adaptive" } },
    {
      modelID: "claude-sonnet-4-6",
      thinking: { type: "enabled", budgetTokens: 32000 },
      sent: { type: "enabled", budgetTokens: 32000 },
    },
  ])(
    "sends $modelID an agent's $thinking.type thinking only if the live model takes it",
    async ({ modelID, thinking, sent }) => {
      //#given an agent built for another model than the one the request goes to
      const input = {
        sessionID: "ses_chat_params",
        agent: { name: "oracle" },
        model: { providerID: "anthropic", id: modelID, capabilities: { temperature: false, reasoning: true } },
        provider: { id: "anthropic" },
        message: {},
      }
      const output: ChatParamsOutput = { options: { thinking } }

      //#when
      await createChatParamsHandler()(input, output)

      //#then
      expect(output.options.thinking).toEqual(sent)
    },
  )

  test("sends the output limit a user wrote on an agent, up to the model's own", async () => {
    //#given the limit in the agent's options, where OpenCode would hand it to the provider
    const request = async (maxTokens: number, maxOutputTokens?: number) => {
      const input = {
        sessionID: "ses_chat_params",
        agent: { name: "oracle" },
        model: {
          providerID: "anthropic",
          id: "claude-sonnet-4-6",
          capabilities: { temperature: false, reasoning: true },
          limit: { output: 64_000 },
        },
        provider: { id: "anthropic" },
        message: {},
      }
      const output: ChatParamsOutput = { maxOutputTokens, options: { maxTokens, serviceTier: "flex" } }
      await createChatParamsHandler()(input, output)
      return output
    }

    //#then
    expect(await request(7_777, 32_000)).toEqual({ maxOutputTokens: 7_777, options: { serviceTier: "flex" } })
    expect(await request(90_000, 32_000)).toEqual({ maxOutputTokens: 64_000, options: { serviceTier: "flex" } })
    // OpenCode asked for no limit
    expect(await request(7_777)).toEqual({ options: { serviceTier: "flex" } })
  })

  test.each([
    { modelID: "kimi-k3.1-pro", effort: "high", sent: "high" },
    { modelID: "deepseek-flash", effort: "low", sent: "low" },
    { modelID: "kimi-k3.1-pro", effort: "xhigh", sent: undefined },
  ])("sends $modelID the effort $effort only if one of its variants sets it", async ({ modelID, effort, sent }) => {
    const input = {
      sessionID: "ses_chat_params",
      agent: { name: "oracle" },
      model: {
        providerID: "moonshotai",
        id: modelID,
        capabilities: { temperature: false, reasoning: true },
        variants: { low: { reasoningEffort: "low" }, high: { reasoningEffort: "high" } },
      },
      provider: { id: "moonshotai" },
      message: {},
    }
    const output: ChatParamsOutput = { options: { reasoningEffort: effort } }

    await createChatParamsHandler()(input, output)

    expect(output.options.reasoningEffort).toBe(sent)
  })

  test("a category's output limit wins over the one written on the agent", async () => {
    setSessionPromptParams("ses_chat_params", { maxOutputTokens: 8_000 })
    const input = {
      sessionID: "ses_chat_params",
      agent: { name: "sisyphus-junior" },
      model: { providerID: "anthropic", id: "claude-sonnet-4-6", capabilities: { reasoning: true } },
      provider: { id: "anthropic" },
      message: {},
    }
    const output: ChatParamsOutput = { maxOutputTokens: 32_000, options: { maxTokens: 64_000 } }

    await createChatParamsHandler()(input, output)

    expect(output).toEqual({ maxOutputTokens: 8_000, options: {} })
  })

  test.each([
    { providerID: "openai", kept: true },
    { providerID: "xai", kept: false },
  ])("written options of an openai agent on $providerID: kept $kept", async ({ providerID, kept }) => {
    const input = {
      sessionID: "ses_chat_params",
      agent: { name: "oracle" },
      model: { providerID, id: "some-model", capabilities: { reasoning: true } },
      provider: { id: providerID },
      message: {},
    }
    const written = { serviceTier: "flex", textVerbosity: "high", maxTokens: 7_777 }
    // OpenCode's own options, and a value a variant put over the written one, are not the user's
    const output: ChatParamsOutput = {
      maxOutputTokens: 32_000,
      options: { ...written, textVerbosity: "low", store: false },
    }

    await createChatParamsHandler({
      writtenOptions: () => ({ providerID: "openai", options: written }),
    })(input, output)

    expect(output).toEqual({
      maxOutputTokens: 7_777,
      options: { textVerbosity: "low", store: false, ...(kept ? { serviceTier: "flex" } : {}) },
    })
  })

  test("written options stay on every anthropic provider", async () => {
    const input = {
      sessionID: "ses_chat_params",
      agent: { name: "oracle" },
      model: { providerID: "anthropic-restricted", id: "claude-sonnet-4-6", capabilities: { reasoning: true } },
      provider: { id: "anthropic-restricted" },
      message: {},
    }
    const options = { thinking: { type: "enabled", budgetTokens: 9_000 } }
    const output: ChatParamsOutput = { options: { ...options } }

    await createChatParamsHandler({ writtenOptions: () => ({ providerID: "anthropic", options }) })(input, output)

    expect(output.options).toEqual(options)
  })
})
