/// <reference types="bun-types" />

import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { PluginInput } from "@opencode-ai/plugin"
import type { BackgroundManager } from "../../features/background-agent"
import { getDataDir } from "../../shared/data-path"
import { getParentProvider } from "../../shared/session-model-state"
import * as parentContextResolver from "../delegate-task/parent-context-resolver"
import { SyncResumeStore } from "../delegate-task/sync-resume-store"
import { clearCallableAgentsCache } from "./agent-resolver"
import { createCallOmoAgent } from "./tools"

type LaunchInput = {
  model?: { providerID: string; modelID: string; variant?: string }
  fallbackChain?: Array<{ providers: string[]; model: string }>
}

const ctx = {
  client: {
    app: { agents: mock(() => Promise.resolve({ data: [{ name: "explore", mode: "subagent" }] })) },
    config: {
      providers: async () => ({
        data: {
          providers: [
            { id: "anthropic", models: { "claude-sonnet-5-5": {}, "claude-haiku-5-5": {} } },
            { id: "anthropic-cybersec", models: { "claude-sonnet-5-5": {} } },
            { id: "openai", models: { "gpt-6-luna-fast": {}, "gpt-7-new": {} } },
            { id: "openai-unrestricted", models: { "gpt-6-luna-fast": {} } },
          ],
        },
      }),
    },
  },
  directory: "/test",
} as unknown as PluginInput

let lastResult: unknown
let continued = 0

async function launchExplore(parentModel: { providerID: string; modelID: string }, model: string): Promise<LaunchInput> {
  spyOn(parentContextResolver, "resolveParentContext").mockResolvedValue({
    sessionID: "parent", messageID: "msg", agent: "sisyphus", model: parentModel,
  })
  const launch = mock((_input: LaunchInput) =>
    Promise.resolve({ id: "bg_1", sessionId: "child", description: "t", agent: "explore", status: "pending" }),
  )
  const manager = { launch, getTask: mock(() => undefined) } as unknown as BackgroundManager
  const tool = createCallOmoAgent(ctx, manager, [], { explore: { model } })
  lastResult = await tool.execute(
    { description: "t", prompt: "p", subagent_type: "explore", run_in_background: true },
    { sessionID: "parent", messageID: "msg", agent: "sisyphus", abort: new AbortController().signal } as never,
  )
  const call = launch.mock.calls[0]
  if (!call) throw new Error("Expected launch to be called")
  return call[0]
}

describe("call_omo_agent under an anthropic-cybersec parent", () => {
  beforeEach(() => {
    clearCallableAgentsCache()
  })
  afterEach(() => {
    ;(parentContextResolver.resolveParentContext as unknown as { mockRestore?: () => void }).mockRestore?.()
  })

  test("moves a listed anthropic agent model to anthropic-cybersec", async () => {
    const launched = await launchExplore({ providerID: "anthropic-cybersec", modelID: "claude-opus-5-5" }, "anthropic/claude-sonnet-5-5")
    expect(launched.model).toEqual({ providerID: "anthropic-cybersec", modelID: "claude-sonnet-5-5" })
  })

  test("keeps an unlisted anthropic agent model on anthropic", async () => {
    const launched = await launchExplore({ providerID: "anthropic-cybersec", modelID: "claude-opus-5-5" }, "anthropic/claude-haiku-5-5")
    expect(launched.model).toEqual({ providerID: "anthropic", modelID: "claude-haiku-5-5" })
  })

  test("leaves a parent that is not on cybersec alone", async () => {
    const launched = await launchExplore({ providerID: "anthropic", modelID: "claude-opus-5-5" }, "anthropic/claude-sonnet-5-5")
    expect(launched.model).toEqual({ providerID: "anthropic", modelID: "claude-sonnet-5-5" })
  })
})

describe("call_omo_agent under a parent on a loaner tier", () => {
  const parent = { providerID: "anthropic-unrestricted", modelID: "claude-opus-5-5" }
  beforeEach(() => {
    clearCallableAgentsCache()
  })
  afterEach(() => {
    ;(parentContextResolver.resolveParentContext as unknown as { mockRestore?: () => void }).mockRestore?.()
  })

  test("moves the agent's GPT model to the same tier", async () => {
    const launched = await launchExplore(parent, "openai/gpt-6-luna-fast")
    expect(launched.model).toEqual({ providerID: "openai-unrestricted", modelID: "gpt-6-luna-fast" })
    expect(launched.followedFrom).toBe("openai")
    expect(String(lastResult)).not.toContain("openai/gpt-6-luna-fast")
  })

  test("keeps an unlisted model plain and names it in the start result", async () => {
    const launched = await launchExplore(parent, "openai/gpt-7-new")
    expect(launched.model).toEqual({ providerID: "openai", modelID: "gpt-7-new" })
    expect(String(lastResult)).toContain("openai/gpt-7-new")
    expect(String(lastResult)).toContain("openai-unrestricted")
  })
})

describe("call_omo_agent continuing an existing session", () => {
  const SOL = "gpt-6-luna-fast"

  async function continueChild(
    child: { parent: string; first: string | null; stored: string; newest: string; modelID?: string; picked?: true; brokenRecord?: true; catalog?: false },
    configured = `openai/${SOL}`,
  ) {
    clearCallableAgentsCache()
    const sessionID = `ses_call_child_${++continued}`
    const { modelID = SOL } = child
    if (child.picked) {
      const model = { providerID: child.newest, modelID, picked: true as const }
      new SyncResumeStore().write({ version: 1, sessionId: sessionID, agent: "explore", tools: {}, model })
    }
    if (child.brokenRecord) {
      new SyncResumeStore().write({ version: 1, sessionId: sessionID, agent: "explore", tools: {} })
      record = join(getDataDir(), "omo", "sync-resume", `${createHash("sha256").update(sessionID).digest("hex")}.json`)
      writeFileSync(record, "{")
    }
    const sent: Array<{ model?: unknown }> = []
    const prompt = mock(async (input: { body: { model?: unknown } }) => {
      sent.push(input.body)
      throw new Error("refused by the test")
    })
    const message = (id: string, providerID: string) => ({ info: { id, role: "user", model: { providerID, modelID } }, parts: [] })
    const client = {
      ...ctx.client,
      ...(child.catalog === false ? { config: { providers: async () => { throw new Error("no catalog") } } } : {}),
      session: {
        get: async () => ({ data: { id: sessionID, directory: "/test", model: { id: modelID, providerID: child.stored } } }),
        message: async () => ({ data: { info: { role: "assistant", providerID: child.parent, modelID: "parent-model" } } }),
        messages: async (input: { query?: { order?: string } }) => {
          if (input.query?.order !== "asc") return { data: [message("msg_newest", child.newest)] }
          if (child.first === null) throw new Error("history offline")
          return { data: [message("msg_first", child.first)] }
        },
        status: async () => ({ data: {} }),
        abort: async () => ({}),
        prompt,
        promptAsync: prompt,
      },
    }
    const tool = createCallOmoAgent({ ...ctx, client } as unknown as PluginInput, {} as unknown as BackgroundManager, [], {
      explore: { model: configured },
    })
    lastResult = await tool.execute(
      { description: "t", prompt: "p", subagent_type: "explore", run_in_background: false, session_id: sessionID },
      { sessionID: "parent", messageID: "msg", agent: "sisyphus", abort: new AbortController().signal } as never,
    )
    lastParent = getParentProvider(sessionID)
    return sent[0]?.model
  }
  let record: string | undefined
  let lastParent: string | undefined
  afterEach(() => {
    if (record) rmSync(record)
    record = undefined
  })

  test.each([
    ["follows its parent onto a tier", { parent: "anthropic-unrestricted", first: "openai", stored: "openai", newest: "openai" }, "openai-unrestricted"],
    ["follows its parent off a tier", { parent: "anthropic", first: "openai-unrestricted", stored: "openai-unrestricted", newest: "openai-unrestricted" }, "openai"],
    ["stays where someone else put it", { parent: "anthropic", first: "openai", stored: "openai-unrestricted", newest: "openai-unrestricted" }, "openai-unrestricted"],
    ["stays where it is when its history cannot tell", { parent: "anthropic", first: null, stored: "openai-unrestricted", newest: "openai-unrestricted" }, "openai-unrestricted"],
  ])("%s", async (_what, child, providerID) => {
    expect(await continueChild(child)).toEqual({ providerID, modelID: SOL })
  })

  test("keeps the model of its last turn, whatever its agent is set to now, and only its provider follows", async () => {
    const child = { parent: "anthropic-unrestricted", first: "openai", stored: "openai", newest: "openai" }
    expect(await continueChild(child, "anthropic/claude-sonnet-5-5")).toEqual({ providerID: "openai-unrestricted", modelID: SOL })
  })

  test("leaves the tier with its parent also while the engine's models cannot be read", async () => {
    const child = { first: "openai-unrestricted", stored: "openai-unrestricted", newest: "openai-unrestricted", catalog: false as const }
    expect(await continueChild({ parent: "anthropic", ...child })).toEqual({ providerID: "openai", modelID: SOL })
    expect(lastParent).toBe("anthropic")
    expect(await continueChild({ parent: "anthropic-unrestricted", ...child })).toEqual({ providerID: "openai-unrestricted", modelID: SOL })
    expect(lastParent).toBe("anthropic-unrestricted")
  })

  test("stays where it is while the record of its pick cannot be read, and the result says so", async () => {
    const child = { parent: "anthropic-unrestricted", first: "openai", stored: "openai", newest: "openai", brokenRecord: true as const }
    expect(await continueChild(child)).toEqual({ providerID: "openai", modelID: SOL })
    expect(String(lastResult)).toContain("whether a person picked its model could not be read")
  })

  test("stays where a person picked its model", async () => {
    const child = { parent: "anthropic-unrestricted", first: "openai", stored: "openai", newest: "openai", picked: true as const }
    expect(await continueChild(child)).toEqual({ providerID: "openai", modelID: SOL })
  })

  test.each(["anthropic-cybersec", "anthropic-restricted"])("takes a child off the tier once its parent moved to %s", async (parent) => {
    const child = { parent, first: "openai-unrestricted", stored: "openai-unrestricted", newest: "openai-unrestricted" }
    expect(await continueChild(child)).toEqual({ providerID: "openai", modelID: SOL })
    expect(await continueChild({ ...child, first: "openai" })).toEqual({ providerID: "openai-unrestricted", modelID: SOL })
  })

  test("puts a plain child of a cybersec parent on anthropic-cybersec, like a new one", async () => {
    const plain = { first: "anthropic", stored: "anthropic", newest: "anthropic", modelID: "claude-sonnet-5-5" }
    expect(await continueChild({ parent: "anthropic-cybersec", ...plain })).toEqual({
      providerID: "anthropic-cybersec",
      modelID: "claude-sonnet-5-5",
    })
  })

  test.each(["anthropic-cybersec", "anthropic-restricted"])("sends a child stored on %s there, not to the configured model", async (stored) => {
    for (const parent of ["anthropic", "anthropic-unrestricted", "anthropic-cybersec"]) {
      const child = { parent, first: stored, stored, newest: stored }
      expect(await continueChild(child)).toEqual({ providerID: stored, modelID: SOL })
      expect(await continueChild(child, "google/gemini-4")).toEqual({ providerID: stored, modelID: SOL })
    }
  })
})

test("call_omo_agent does not wait on for an engine that never lists its models", async () => {
  jest.useFakeTimers()
  try {
    clearCallableAgentsCache()
    let asked = () => {}
    const reading = new Promise<void>((resolve) => { asked = resolve })
    const client = {
      ...ctx.client,
      config: { providers: () => { asked(); return new Promise(() => {}) } },
    }
    const tool = createCallOmoAgent({ ...ctx, client } as unknown as PluginInput, {} as unknown as BackgroundManager, [], {})
    const result = tool.execute(
      { description: "t", prompt: "p", subagent_type: "explore", run_in_background: true },
      { sessionID: "parent", messageID: "msg", agent: "sisyphus", abort: new AbortController().signal } as never,
    )
    await reading
    jest.advanceTimersByTime(2_000)
    expect(String(await result)).toContain("Could not read configured models")
  } finally {
    jest.useRealTimers()
  }
})
