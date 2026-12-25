import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { releaseAllPromptAsyncReservationsForTesting } from "../../shared/prompt-async-gate"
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
              { id: "openai-prioritized", models: { "gpt-6.2-sol": { variants: { high: {} } } } },
            ],
          },
        }
      },
    },
    session: {
      message: async () => ({
        data: { info: { role: "assistant", providerID: input.parentProvider ?? "anthropic" } },
      }),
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
  test.each([
    "openai",
    "openai-prioritized",
  ])("runs on the pick on %s, with the setting's model as the first fallback, and reads the catalog once", async (providerID) => {
    const { tool, launches, asked, result, catalogReads } = await launchExplore({
      resolve: async () => ({ model: `${providerID}/gpt-6.2-sol`, variant: "high" }),
    })
    expect(tool).toMatchObject({ taskModelDefault: 2 })
    expect(asked).toEqual([{ kind: "agent", name: "explore" }])
    expect(launches[0]?.model).toEqual({ providerID, modelID: "gpt-6.2-sol", variant: "high" })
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

  test("keeps a parent's cybersec route, whatever is picked", async () => {
    const { launches, result } = await launchExplore({
      parentProvider: "anthropic-cybersec",
      resolve: async () => ({ model: "openai/gpt-6.2-sol", variant: "high" }),
    })
    expect(launches[0]?.model).toMatchObject({ modelID: "claude-haiku-5-5" })
    expect(result).not.toContain("picked")
  })
})

describe("call_omo_agent continuing a session", () => {
  const CHILD = "ses_child"
  /** Continues a child whose last turn is given. The prompt is refused, so that the call ends there. */
  async function continueChild(messages: () => Promise<unknown>) {
    const prompts: Array<{ model?: object; variant?: string }> = []
    const asked: unknown[] = []
    let catalogReads = 0
    const client = {
      app: { agents: async () => ({ data: [{ name: "explore", mode: "subagent" }] }) },
      config: {
        providers: async () => {
          catalogReads++
          return { data: { providers: [{ id: "openai", models: { "gpt-6-luna-fast": {} } }] } }
        },
      },
      session: {
        get: async () => ({ data: { id: CHILD } }),
        status: async () => ({ data: {} }),
        messages,
        prompt: async ({ body }: { body: { model?: object; variant?: string } }) => {
          prompts.push({ model: body.model, variant: body.variant })
          throw new Error("refused by the test")
        },
      },
    }
    const tool = createCallOmoAgent(unsafeTestValue({ client, directory: "/test" }), unsafeTestValue({}), [], {
      explore: { model: "openai/gpt-6-luna-fast", variant: "low" },
    })
    const result = await tool.execute(
      { description: "t", prompt: "go on", subagent_type: "explore", run_in_background: false, session_id: CHILD },
      unsafeTestValue({
        sessionID: "parent",
        messageID: "msg",
        agent: "sisyphus",
        abort: new AbortController().signal,
        taskModelDefault: { version: 2, resolve: async (target: unknown) => void asked.push(target) },
      }),
    )
    return { prompts, asked, catalogReads, result: String(result) }
  }
  const model = { providerID: "openai-prioritized", modelID: "gpt-6.2-sol" }
  const turn = (variant?: string) => async () => ({
    data: [
      { info: { id: "msg_1", role: "user", agent: "explore", model: { ...model, variant } }, parts: [] },
      {
        info: { id: "msg_2", parentID: "msg_1", role: "assistant", ...model, variant, finish: "stop", time: { created: 1, completed: 2 } },
        parts: [{ type: "text", text: "done" }],
      },
    ],
  })
  afterEach(() => releaseAllPromptAsyncReservationsForTesting())

  test.each([
    ["its effort", "high", "high"],
    ["the model's default effort", undefined, "default"],
  ])("keeps the model of its last turn with %s, without looking for a new one", async (_name, last, variant) => {
    const { prompts, asked, catalogReads } = await continueChild(turn(last))
    expect(prompts).toEqual([{ model, variant }])
    expect(asked).toEqual([])
    expect(catalogReads).toBe(0)
  })

  test("is refused when its last turn cannot be read", async () => {
    const { prompts, result } = await continueChild(async () => ({ error: { message: "database is locked" } }))
    expect(prompts).toEqual([])
    expect(result).toContain("database is locked")
  })

  test("gives a session without a turn the agent's setting", async () => {
    const { prompts } = await continueChild(async () => ({ data: [] }))
    expect(prompts).toEqual([{ model: { providerID: "openai", modelID: "gpt-6-luna-fast" }, variant: "low" }])
  })
})
