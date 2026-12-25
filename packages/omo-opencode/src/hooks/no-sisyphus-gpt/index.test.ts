/// <reference types="bun-types" />

import { describe, expect, spyOn, test } from "bun:test"
import type { PluginInput } from "@opencode-ai/plugin"
import { _resetForTesting, registerAgentName, updateSessionAgent } from "../../features/claude-code-session-state"
import { getAgentDisplayName } from "../../shared/agent-display-names"
import { createThinkModeHook } from "../think-mode"
import { createNoSisyphusGptHook } from "./index"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"

const SISYPHUS_DISPLAY = getAgentDisplayName("sisyphus")
const HEPHAESTUS_DISPLAY = getAgentDisplayName("hephaestus")

type HookOutput = {
  message: {
    agent?: string
    model: { providerID?: string; modelID?: string; variant?: string }
    [key: string]: unknown
  }
  parts: unknown[]
}

function createOutput(model: HookOutput["message"]["model"] = {}): HookOutput {
  return {
    message: { model },
    parts: [],
  }
}

function createHookContext(showToast: (input: unknown) => Promise<unknown>): PluginInput {
  return unsafeTestValue<PluginInput>({
    client: { tui: { showToast } },
  })
}

describe("no-sisyphus-gpt hook", () => {
  test("shows toast on every chat.message when sisyphus uses unsupported gpt model", async () => {
    // given - sisyphus (display name) with a GPT model that lacks native support, Hephaestus registered
    _resetForTesting()
    registerAgentName("hephaestus")
    const showToast = spyOn({ fn: async () => ({}) }, "fn")
    const hook = createNoSisyphusGptHook(createHookContext(showToast))

    const output1 = createOutput()
    const output2 = createOutput()

    // when - chat.message is called repeatedly with display name
    await hook["chat.message"]?.(
      {
        sessionID: "ses_1",
        agent: SISYPHUS_DISPLAY,
        model: { providerID: "openai", modelID: "gpt-4.1" },
      },
      output1,
    )
    await hook["chat.message"]?.(
      {
        sessionID: "ses_1",
        agent: SISYPHUS_DISPLAY,
        model: { providerID: "openai", modelID: "gpt-4.1" },
      },
      output2,
    )

    // then - toast is shown for every message
    expect(showToast).toHaveBeenCalledTimes(2)
    expect(output1.message.agent).toBe("hephaestus")
    expect(output2.message.agent).toBe("hephaestus")
    const firstToastCall = (showToast.mock.calls as Array<Array<unknown>>)[0]?.[0]
    expect(firstToastCall).toMatchObject({
      body: {
        title: "NEVER Use Sisyphus with GPT",
        variant: "error",
      },
    })
  })

  test("does not show toast for gpt-5.4 model (Sisyphus has specialized support)", async () => {
    // given - sisyphus with gpt-5.4 model (should be allowed)
    const showToast = spyOn({ fn: async () => ({}) }, "fn")
    const hook = createNoSisyphusGptHook(createHookContext(showToast))

    const output = createOutput()

    // when - chat.message runs with gpt-5.4
    await hook["chat.message"]?.(
      {
        sessionID: "ses_gpt54",
        agent: SISYPHUS_DISPLAY,
        model: { providerID: "openai", modelID: "gpt-5.4" },
      },
      output,
    )

    // then - no toast, agent NOT switched to Hephaestus
    expect(showToast).toHaveBeenCalledTimes(0)
    expect(output.message.agent).toBeUndefined()
  })

  test("does not show toast for gpt-5.5 model (native Sisyphus support)", async () => {
    // given - sisyphus with gpt-5.5 model (should be allowed)
    const showToast = spyOn({ fn: async () => ({}) }, "fn")
    const hook = createNoSisyphusGptHook(createHookContext(showToast))

    const output = createOutput()

    // when - chat.message runs with gpt-5.5
    await hook["chat.message"]?.(
      {
        sessionID: "ses_gpt55",
        agent: SISYPHUS_DISPLAY,
        model: { providerID: "openai", modelID: "gpt-5.5" },
      },
      output,
    )

    // then - no toast, agent NOT switched to Hephaestus
    expect(showToast).toHaveBeenCalledTimes(0)
    expect(output.message.agent).toBeUndefined()
  })

  test("does not show toast for gpt-5.6 Sol model (native Sisyphus support)", async () => {
    // given Sisyphus uses the automatic GPT-5.6 Sol fallback
    const showToast = spyOn({ fn: async () => ({}) }, "fn")
    const hook = createNoSisyphusGptHook(createHookContext(showToast))
    const output = createOutput({ providerID: "openai", modelID: "gpt-5.6-sol" })

    // when chat.message applies the compatibility guard
    await hook["chat.message"]?.(
      {
        sessionID: "ses_gpt56_sol",
        agent: SISYPHUS_DISPLAY,
        model: { providerID: "openai", modelID: "gpt-5.6-sol" },
      },
      output,
    )

    // then Sisyphus remains selected with its configured Sol effort
    expect(showToast).toHaveBeenCalledTimes(0)
    expect(output.message.agent).toBeUndefined()
    expect(output.message.model.variant).toBe("medium")
  })

  test("sets medium variant for gpt-5.5 model when native Sisyphus support is used", async () => {
    // given - sisyphus with gpt-5.5 model and no selected variant
    const showToast = spyOn({ fn: async () => ({}) }, "fn")
    const hook = createNoSisyphusGptHook(createHookContext(showToast))

    const output = createOutput({ providerID: "openai", modelID: "gpt-5.5" })

    // when - chat.message runs with gpt-5.5
    await hook["chat.message"]?.(
      {
        sessionID: "ses_gpt55_medium",
        agent: SISYPHUS_DISPLAY,
        model: { providerID: "openai", modelID: "gpt-5.5" },
      },
      output,
    )

    // then - Sisyphus stays active and receives its configured GPT-5.5 variant
    expect(showToast).toHaveBeenCalledTimes(0)
    expect(output.message.agent).toBeUndefined()
    expect(output.message.model.variant).toBe("medium")
  })

  test("preserves selected variant for gpt-5.5 model when native Sisyphus support is used", async () => {
    // given - sisyphus with gpt-5.5 model and a selected variant
    const showToast = spyOn({ fn: async () => ({}) }, "fn")
    const hook = createNoSisyphusGptHook(createHookContext(showToast))

    const output = createOutput({ providerID: "openai", modelID: "gpt-5.5", variant: "high" })

    // when - chat.message runs with gpt-5.5
    await hook["chat.message"]?.(
      {
        sessionID: "ses_gpt55_high",
        agent: SISYPHUS_DISPLAY,
        model: { providerID: "openai", modelID: "gpt-5.5" },
      },
      output,
    )

    // then - user-selected variant is not overwritten
    expect(showToast).toHaveBeenCalledTimes(0)
    expect(output.message.agent).toBeUndefined()
    expect(output.message.model.variant).toBe("high")
  })

  test.each([
    ["moved to Claude", "gpt-6.2-sol", { providerID: "anthropic", modelID: "claude-opus-5-5" }, undefined],
    ["moved to GPT", "claude-opus-5-5", { providerID: "openai", modelID: "gpt-6.2-sol" }, "high"],
  ])("takes the effort from the model a fallback %s", async (_name, asked, model, variant) => {
    const hook = createNoSisyphusGptHook(createHookContext(async () => ({})))
    const output = createOutput({ ...model })

    await hook["chat.message"](
      { sessionID: "ses_fallback", agent: SISYPHUS_DISPLAY, model: { providerID: "any", modelID: asked } },
      output,
    )

    expect(output.message.model.variant).toBe(variant)
  })

  test.each([
    ["openai", "high"],
    ["openai-restricted", undefined],
  ])("sets the default effort only when %s itself offers it", async (providerID, variant) => {
    const all = [
      { id: "openai", models: { "gpt-6.2-sol": { variants: { high: {} } } } },
      { id: "openai-restricted", models: { "gpt-6.2-sol": { variants: { low: {} } } } },
    ]
    const client = { tui: { showToast: async () => ({}) }, config: { providers: async () => ({ data: { providers: all } }) } }
    const model = { providerID, modelID: "gpt-6.2-sol" }
    const output = createOutput({ ...model })

    await createNoSisyphusGptHook(unsafeTestValue<PluginInput>({ client }))["chat.message"](
      { sessionID: "ses_offered", agent: SISYPHUS_DISPLAY, model },
      output,
    )

    expect(output.message.model.variant).toBe(variant)
  })

  test("gives no default effort to a message that asked for more thinking", async () => {
    const model = { providerID: "openai", modelID: "gpt-5.5" }
    const output = {
      message: { id: "msg_1", agent: SISYPHUS_DISPLAY, model: { ...model } },
      parts: [{ type: "text", text: "ultrathink about this" }],
    }

    await createThinkModeHook()["chat.message"]({ sessionID: "ses_think" }, output)
    await createNoSisyphusGptHook(createHookContext(async () => ({})))["chat.message"](
      { sessionID: "ses_think", agent: SISYPHUS_DISPLAY, model },
      output,
    )

    expect(output.message.model).toEqual(model)
  })

  test("does not show toast for non-gpt model", async () => {
    // given - sisyphus with claude model
    const showToast = spyOn({ fn: async () => ({}) }, "fn")
    const hook = createNoSisyphusGptHook(createHookContext(showToast))

    const output = createOutput()

    // when - chat.message runs
    await hook["chat.message"]?.(
      {
        sessionID: "ses_2",
        agent: SISYPHUS_DISPLAY,
        model: { providerID: "anthropic", modelID: "claude-opus-4-7" },
      },
      output,
    )

    // then - no toast
    expect(showToast).toHaveBeenCalledTimes(0)
    expect(output.message.agent).toBeUndefined()
  })

  test("does not show toast for non-sisyphus agent", async () => {
    // given - hephaestus with gpt model
    const showToast = spyOn({ fn: async () => ({}) }, "fn")
    const hook = createNoSisyphusGptHook(createHookContext(showToast))

    const output = createOutput()

    // when - chat.message runs
    await hook["chat.message"]?.(
      {
        sessionID: "ses_3",
        agent: HEPHAESTUS_DISPLAY,
        model: { providerID: "openai", modelID: "gpt-5.4" },
      },
      output,
    )

    // then - no toast
    expect(showToast).toHaveBeenCalledTimes(0)
    expect(output.message.agent).toBeUndefined()
  })

  test("uses session agent fallback when input agent is missing", async () => {
    // given - session agent saved with display name (as OpenCode stores it)
    _resetForTesting()
    registerAgentName("hephaestus")
    updateSessionAgent("ses_4", SISYPHUS_DISPLAY)
    const showToast = spyOn({ fn: async () => ({}) }, "fn")
    const hook = createNoSisyphusGptHook(createHookContext(showToast))

    const output = createOutput()

    // when - chat.message runs without input.agent
    await hook["chat.message"]?.(
      {
        sessionID: "ses_4",
        model: { providerID: "openai", modelID: "gpt-4o" },
      },
      output,
    )

    // then - toast shown via session-agent fallback
    expect(showToast).toHaveBeenCalledTimes(1)
    expect(output.message.agent).toBe("hephaestus")
  })
})
