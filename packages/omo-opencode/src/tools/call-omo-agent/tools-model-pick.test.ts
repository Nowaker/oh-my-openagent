import { afterEach, describe, expect, jest, spyOn, test } from "bun:test"
import { releaseAllPromptAsyncReservationsForTesting } from "../../shared/prompt-async-gate"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import * as parentContextResolver from "../delegate-task/parent-context-resolver"
import { SyncResumeStore } from "../delegate-task/sync-resume-store"
import { readContinuedModel } from "./continued-model"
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
    expect(launches[0]?.model).toEqual({ providerID, modelID: "gpt-6.2-sol", variant: "high", picked: true })
    expect(launches[0]?.fallbackChain?.[0]).toEqual({ providers: ["anthropic"], model: "claude-haiku-5-5" })
    expect(result).not.toContain("not used")
    expect(catalogReads).toBe(1)
  })

  test("stays on the provider it was picked on under a parent on a loaner tier", async () => {
    const { launches, result } = await launchExplore({
      parentProvider: "anthropic-prioritized",
      resolve: async () => ({ model: "openai/gpt-6.2-sol", variant: "high" }),
    })
    expect(launches[0]?.model).toEqual({ providerID: "openai", modelID: "gpt-6.2-sol", variant: "high", picked: true })
    expect(result).not.toContain("is not listed under")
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
  async function continueChild(
    messages: () => Promise<unknown>,
    { stored, catalog = true }: { readonly stored?: object; readonly catalog?: boolean } = {},
  ) {
    const chains: Array<ReadonlyArray<{ providers: string[]; model: string }> | undefined> = []
    const prompts: Array<{ model?: object; variant?: string }> = []
    const asked: unknown[] = []
    const client = {
      app: { agents: async () => ({ data: [{ name: "explore", mode: "subagent" }] }) },
      config: {
        providers: async () => {
          if (!catalog) throw new Error("the catalog is not there")
          return { data: { providers: [{ id: "openai", models: { "gpt-6-luna-fast": {} } }] } }
        },
      },
      session: {
        get: async () => ({ data: { id: CHILD, ...(stored ? { model: stored } : {}) } }),
        status: async () => ({ data: {} }),
        messages,
        prompt: async ({ body }: { body: { model?: object; variant?: string } }) => {
          prompts.push({ model: body.model, variant: body.variant })
          throw new Error("refused by the test")
        },
      },
    }
    const tool = createCallOmoAgent(
      unsafeTestValue({ client, directory: "/test" }),
      unsafeTestValue({}),
      [],
      { explore: { model: "openai/gpt-6-luna-fast", variant: "low", fallback_models: ["openai/gpt-6.1-sol"] } },
      undefined,
      unsafeTestValue({
        setSessionFallbackChain: (_session: string, chain: (typeof chains)[number]) => chains.push(chain),
        clearSessionFallbackChain: () => {},
      }),
    )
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
    return { prompts, asked, chains, result: String(result) }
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

  const SETTING = { model: { providerID: "openai", modelID: "gpt-6-luna-fast" }, variant: "low" }

  test.each([
    ["its effort", "high", "high"],
    ["the model's default effort", undefined, "default"],
  ])("keeps the model of its last turn with %s, and the setting comes after a failure", async (_name, last, variant) => {
    const { prompts, asked, chains } = await continueChild(turn(last))
    expect(prompts).toEqual([{ model, variant }])
    expect(asked).toEqual([])
    expect(chains.map((chain) => chain?.map((entry) => entry.model))).toEqual([["gpt-6-luna-fast", "gpt-6.1-sol"]])
  })

  test("needs no catalog", async () => {
    const { prompts } = await continueChild(turn("high"), { catalog: false })
    expect(prompts).toEqual([{ model, variant: "high" }])
  })

  const stored = { id: "gpt-6.2-sol", providerID: "openai-prioritized", variant: "high" }
  /** Only the first read fails: the prompt gate has its own, and sends nothing into a history it cannot read. */
  const failingOnce = () => {
    let reads = 0
    return async () => (reads++ === 0 ? { error: { message: "database is locked" } } : turn("low")())
  }
  const nameless = async () => ({ data: [{ info: { id: "msg_1", role: "user" }, parts: [] }] })
  test.each([
    ["cannot be read just then", failingOnce()],
    ["names no model", nameless],
  ])("goes on with the model stored for it when its history %s", async (_name, history) => {
    const { prompts } = await continueChild(history, { stored })
    expect(prompts).toEqual([{ model, variant: "high" }])
  })

  test("goes on without naming a model when nothing says which one it runs on", async () => {
    const { prompts } = await continueChild(nameless)
    expect(prompts).toEqual([{ model: undefined, variant: undefined }])
  })

  test("goes on after two seconds without an answer", async () => {
    jest.useFakeTimers()
    try {
      const reading = readContinuedModel(
        unsafeTestValue({ session: { messages: () => new Promise(() => {}), get: async () => ({ data: { model: stored } }) } }),
        CHILD,
      )
      jest.advanceTimersByTime(2_000)
      expect(await reading).toEqual({ model: { ...model, variant: "high" } })
    } finally {
      jest.useRealTimers()
    }
  })

  test("still knows that a person picked the model, until it runs on another one", async () => {
    const session = `ses_${crypto.randomUUID()}`
    new SyncResumeStore().write({
      version: 1,
      sessionId: session,
      agent: "explore",
      tools: {},
      model: { ...model, variant: "high", picked: true },
    })
    const read = (messages: () => Promise<unknown>) =>
      readContinuedModel(unsafeTestValue({ session: { messages, get: async () => ({ data: {} }) } }), session)
    expect(await read(turn("high"))).toEqual({ model: { ...model, variant: "high", picked: true } })
    const other = { info: { id: "msg_3", role: "user", model: { providerID: "openai", modelID: "gpt-6.1-sol" } }, parts: [] }
    expect(await read(async () => ({ data: [other] }))).toEqual({
      model: { providerID: "openai", modelID: "gpt-6.1-sol", variant: "default" },
    })
  })

  test("gives a session without a turn the agent's setting", async () => {
    const { prompts } = await continueChild(async () => ({ data: [] }), { stored })
    expect(prompts).toEqual([SETTING])
  })
})
