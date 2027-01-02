import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import * as engineModels from "../../shared/engine-models"
import type { FallbackEntry } from "../../shared/model-requirements"
import { clearSessionModel, type SessionModel, setRunningModel, setSessionModel } from "../../shared/session-model-state"
import type { ConcurrencyManager } from "./concurrency"
import type { OpencodeClient, QueueItem } from "./constants"
import { tryFallbackRetry } from "./fallback-retry-handler"
import type { BackgroundTask } from "./types"

/* The cache file as a tab without the tiers rewrites it. */
const STALE_CACHE = {
  connected: ["openai", "anthropic", "openai-unrestricted"],
  models: { openai: ["gpt-6.2-sol"], anthropic: ["claude-opus-5-5"], "openai-unrestricted": ["gpt-7-new"] },
  updatedAt: "2026-12-25T00:00:00.000Z",
}

afterEach(() => {
  mock.restore()
  clearSessionModel("ses_parent")
})

async function retry(input: { parent: string | undefined; child: string; chain: FallbackEntry[]; engine: Record<string, string[]> | undefined }) {
  const lists = (modelID: string, providerID: string) => input.engine && (input.engine[providerID]?.includes(modelID) ?? false)
  spyOn(engineModels, "engineLists").mockImplementation(lists)
  spyOn(engineModels, "listedByEngine").mockImplementation((modelID, providerID) => lists(modelID, providerID) ?? false)
  const task: BackgroundTask = {
    id: "bg_tier", sessionId: "ses_tier", agent: "explore", status: "running", description: "tier child", prompt: "look",
    parentSessionId: "ses_parent", parentMessageId: "msg_parent",
    ...(input.parent ? { parentModel: { providerID: input.parent, modelID: "parent-model" } } : {}),
    model: { providerID: input.child, modelID: "gpt-6-luna-fast" },
    fallbackChain: input.chain,
  }
  const queuesByKey = new Map<string, QueueItem[]>()
  const retried = await tryFallbackRetry({
    task,
    errorInfo: { name: "SessionRetry", message: "rate limited" },
    source: "test",
    concurrencyManager: { release: () => {}, getConcurrencyKey: (key: string) => key } as unknown as ConcurrencyManager,
    client: { session: { abort: async () => ({}) } } as unknown as OpencodeClient,
    idleDeferralTimers: new Map(),
    queuesByKey,
    processKey: () => {},
    deps: {
      readProviderModelsCache: () => STALE_CACHE,
      readConnectedProvidersCache: () => STALE_CACHE.connected,
      shouldRetryError: () => true,
    },
  })
  const queued = [...queuesByKey.values()].flat()[0]?.input
  return { retried, task, followedFrom: queued?.followedFrom, parent: queued?.parentModel?.providerID, model: queued?.model && `${queued.model.providerID}/${queued.model.modelID}` }
}

const ENGINE = { "anthropic-unrestricted": ["claude-opus-5-5"], "openai-unrestricted": ["gpt-6.2-sol"], "anthropic-cybersec": ["claude-opus-5-5"] }

describe("a background child's fallback retry", () => {
  test("stays on the tier the engine lists, whatever the shared cache file says", async () => {
    const chain = [{ providers: ["anthropic-unrestricted"], model: "claude-opus-5-5" }]
    const { model } = await retry({ parent: "openai-unrestricted", child: "openai-unrestricted", chain, engine: ENGINE })
    expect(model).toBe("anthropic-unrestricted/claude-opus-5-5")
  })

  test("skips a tier model the engine does not list", async () => {
    const chain = [
      { providers: ["openai-unrestricted"], model: "gpt-7-new" },
      { providers: ["anthropic-unrestricted"], model: "claude-opus-5-5" },
    ]
    const { model } = await retry({ parent: "openai-unrestricted", child: "openai-unrestricted", chain, engine: ENGINE })
    expect(model).toBe("anthropic-unrestricted/claude-opus-5-5")
  })

  test("a plain entry follows the parent like a new child, and the task keeps the placed chain", async () => {
    const chain = [{ providers: ["anthropic"], model: "claude-opus-5-5" }]
    const onTier = await retry({ parent: "openai-unrestricted", child: "openai-unrestricted", chain, engine: ENGINE })
    expect(onTier).toMatchObject({ model: "anthropic-unrestricted/claude-opus-5-5", followedFrom: "anthropic" })
    expect(onTier.task.fallbackChain).toEqual([{ providers: ["anthropic-unrestricted"], model: "claude-opus-5-5", inheritedTier: "unrestricted" }])
    const cybersec = await retry({ parent: "anthropic-cybersec", child: "openai", chain, engine: ENGINE })
    expect(cybersec.model).toBe("anthropic-cybersec/claude-opus-5-5")
  })

  test("a tier entry stays usable while the engine's list is not known yet", async () => {
    const chain = [{ providers: ["anthropic-unrestricted"], model: "claude-opus-5-5" }]
    const { model } = await retry({ parent: "openai-unrestricted", child: "openai-unrestricted", chain, engine: undefined })
    expect(model).toBe("anthropic-unrestricted/claude-opus-5-5")
  })

  test.each([
    ["to plain accounts", "openai", "anthropic"],
    ["to another tier", "openai-prioritized", "anthropic-prioritized"],
    ["not on to a cybersec route by way of the tier's name", "google", "anthropic"],
  ])("an entry that only followed the parent onto a tier leaves it with the parent, %s", async (_where, parent, provider) => {
    const chain = [{ providers: ["anthropic-unrestricted"], model: "claude-opus-5-5", inheritedTier: "unrestricted" }]
    const engine = { ...ENGINE, "anthropic-prioritized": ["claude-opus-5-5"] }
    const { model } = await retry({ parent, child: "openai-unrestricted", chain, engine })
    expect(model).toBe(`${provider}/claude-opus-5-5`)
  })

  const followed = [{ providers: ["anthropic-unrestricted"], model: "claude-opus-5-5", inheritedTier: "unrestricted" }]

  test("goes to plain when nobody knows the parent's model, as after a restart", async () => {
    const { model } = await retry({ parent: undefined, child: "openai-unrestricted", chain: followed, engine: ENGINE })
    expect(model).toBe("anthropic/claude-opus-5-5")
  })

  test.each([
    ["was prompted on plain", setSessionModel],
    ["was switched to plain within its turn", (id: string, model: SessionModel) => setRunningModel(id, "msg_step", model)],
  ])("leaves the tier with a parent that %s while the child ran, and the new child knows", async (_how, moveParent) => {
    setSessionModel("ses_parent", { providerID: "openai-unrestricted", modelID: "parent-model" })
    const before = await retry({ parent: "openai-unrestricted", child: "openai-unrestricted", chain: followed, engine: ENGINE })
    expect(before.model).toBe("anthropic-unrestricted/claude-opus-5-5")
    moveParent("ses_parent", { providerID: "openai", modelID: "parent-model" })
    const after = await retry({ parent: "openai-unrestricted", child: "openai-unrestricted", chain: followed, engine: ENGINE })
    expect(after).toMatchObject({ model: "anthropic/claude-opus-5-5", parent: "openai" })
  })

  test.each(["openai", undefined])("an entry whose tier somebody configured stays, under a parent on %s", async (parent) => {
    const chain = [{ providers: ["anthropic-unrestricted"], model: "claude-opus-5-5" }]
    const { model, followedFrom } = await retry({ parent, child: "openai", chain, engine: ENGINE })
    expect(model).toBe("anthropic-unrestricted/claude-opus-5-5")
    expect(followedFrom).toBeUndefined()
  })

  test("under a plain parent nothing changes", async () => {
    const chain = [{ providers: ["anthropic"], model: "claude-opus-5-5" }]
    const { model } = await retry({ parent: "openai", child: "openai", chain, engine: ENGINE })
    expect(model).toBe("anthropic/claude-opus-5-5")
  })
})
