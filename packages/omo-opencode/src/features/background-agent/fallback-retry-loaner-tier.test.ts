import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import * as engineModels from "../../shared/engine-models"
import type { FallbackEntry } from "../../shared/model-requirements"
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

afterEach(() => mock.restore())

async function retry(input: { parent: string; child: string; chain: FallbackEntry[]; engine: Record<string, string[]> | undefined }) {
  const lists = (modelID: string, providerID: string) => input.engine && (input.engine[providerID]?.includes(modelID) ?? false)
  spyOn(engineModels, "engineLists").mockImplementation(lists)
  spyOn(engineModels, "listedByEngine").mockImplementation((modelID, providerID) => lists(modelID, providerID) ?? false)
  const task: BackgroundTask = {
    id: "bg_tier", sessionId: "ses_tier", agent: "explore", status: "running", description: "tier child", prompt: "look",
    parentSessionId: "ses_parent", parentMessageId: "msg_parent",
    parentModel: { providerID: input.parent, modelID: "parent-model" },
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
  return { retried, task, model: queued?.model && `${queued.model.providerID}/${queued.model.modelID}` }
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
    expect(onTier.model).toBe("anthropic-unrestricted/claude-opus-5-5")
    expect(onTier.task.fallbackChain).toEqual([{ providers: ["anthropic-unrestricted"], model: "claude-opus-5-5" }])
    const cybersec = await retry({ parent: "anthropic-cybersec", child: "openai", chain, engine: ENGINE })
    expect(cybersec.model).toBe("anthropic-cybersec/claude-opus-5-5")
  })

  test("a tier entry stays usable while the engine's list is not known yet", async () => {
    const chain = [{ providers: ["anthropic-unrestricted"], model: "claude-opus-5-5" }]
    const { model } = await retry({ parent: "openai-unrestricted", child: "openai-unrestricted", chain, engine: undefined })
    expect(model).toBe("anthropic-unrestricted/claude-opus-5-5")
  })

  test("under a plain parent nothing changes", async () => {
    const chain = [{ providers: ["anthropic"], model: "claude-opus-5-5" }]
    const { model } = await retry({ parent: "openai", child: "openai", chain, engine: ENGINE })
    expect(model).toBe("anthropic/claude-opus-5-5")
  })
})
