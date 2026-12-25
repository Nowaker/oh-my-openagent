import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import * as parentContextResolver from "../delegate-task/parent-context-resolver"
import { createCallOmoAgent } from "./tools"

type Launch = { model?: object; fallbackChain?: Array<{ providers: string[]; model: string; variant?: string }> }

const parentOn = (providerID: string) =>
  spyOn(parentContextResolver, "resolveParentContext").mockResolvedValue({
    sessionID: "parent",
    messageID: "msg",
    agent: "sisyphus",
    model: { providerID, modelID: "claude-opus-5-5" },
  })
let parent: ReturnType<typeof parentOn> | undefined
afterEach(() => parent?.mockRestore())

async function launchExplore(input: {
  readonly resolve: () => Promise<{ model: string; variant: string | null } | undefined>
  readonly setting?: string
  readonly parentProvider?: string
}) {
  parent = parentOn(input.parentProvider ?? "anthropic")
  const launches: Launch[] = []
  const asked: unknown[] = []
  let catalogReads = 0
  const client = {
    app: { agents: async () => ({ data: [{ name: "explore", mode: "subagent" }] }) },
    config: {
      providers: async () => {
        catalogReads++
        return {
          data: {
            providers: [
              { id: "anthropic", models: { "claude-haiku-5-5": {} } },
              { id: "openai", models: { "gpt-6.2-sol": { variants: { high: {} } } } },
            ],
          },
        }
      },
    },
  }
  const manager = {
    launch: async (launch: Launch) => {
      launches.push(launch)
      return { id: "bg_1", sessionId: "child", description: "t", agent: "explore", status: "pending" }
    },
    getTask: () => undefined,
  }
  const tool = createCallOmoAgent(unsafeTestValue({ client, directory: "/test" }), unsafeTestValue(manager), [], {
    explore: { model: input.setting ?? "anthropic/claude-haiku-5-5" },
  })
  const result = await tool.execute(
    { description: "t", prompt: "p", subagent_type: "explore", run_in_background: true },
    unsafeTestValue({
      sessionID: "parent",
      messageID: "msg",
      agent: "sisyphus",
      abort: new AbortController().signal,
      taskModelDefault: {
        version: 2,
        resolve: (target: unknown) => {
          asked.push(target)
          return input.resolve()
        },
      },
    }),
  )
  return { tool, launches, asked, result: String(result), catalogReads }
}

describe("call_omo_agent with a model picked for its agent", () => {
  test("runs on the pick, with the setting's model as the first fallback, and reads the catalog once", async () => {
    const { tool, launches, asked, result, catalogReads } = await launchExplore({
      resolve: async () => ({ model: "openai/gpt-6.2-sol", variant: "high" }),
    })
    expect(tool).toMatchObject({ taskModelDefault: 2 })
    expect(asked).toEqual([{ kind: "agent", name: "explore" }])
    expect(launches[0]?.model).toEqual({ providerID: "openai", modelID: "gpt-6.2-sol", variant: "high" })
    expect(launches[0]?.fallbackChain?.[0]).toEqual({ providers: ["anthropic"], model: "claude-haiku-5-5" })
    expect(result).not.toContain("not used")
    expect(catalogReads).toBe(1)
  })

  test.each([
    [
      "it is not set up here",
      async () => ({ model: "openai/gpt-7", variant: null }),
      "openai/gpt-7 is not available on this machine",
    ],
    ["the lookup is rejected", () => Promise.reject(new Error("database is locked")), "database is locked"],
  ])("runs on the setting and says so when %s", async (_name, resolve, reason) => {
    const { launches, result } = await launchExplore({ resolve })
    expect(launches[0]?.model).toEqual({ providerID: "anthropic", modelID: "claude-haiku-5-5" })
    expect(result).toEndWith(`${reason}; using anthropic/claude-haiku-5-5.`)
  })

  test("doesn't ask under a parent on a cybersec route", async () => {
    const { launches, asked } = await launchExplore({
      parentProvider: "anthropic-cybersec",
      resolve: async () => ({ model: "openai/gpt-6.2-sol", variant: "high" }),
    })
    expect(asked).toEqual([])
    expect(launches[0]?.model).toMatchObject({ modelID: "claude-haiku-5-5" })
  })
})
