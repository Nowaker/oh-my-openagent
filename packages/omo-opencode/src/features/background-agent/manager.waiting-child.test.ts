import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PluginInput } from "@opencode-ai/plugin"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import * as engineModels from "../../shared/engine-models"
import { releaseAllPromptAsyncReservationsForTesting } from "../../shared/prompt-async-gate"
import { clearSessionModel, setRunningModel } from "../../shared/session-model-state"
import type { ConcurrencyManager } from "./concurrency"
import { BackgroundManager } from "./manager"
import { TaskRecoveryStore } from "./task-recovery-store"
import type { BackgroundTask, LaunchInput, ResumeInput } from "./types"

const SOL = "gpt-6.2-sol"
const PARENT = "ses_waiting_parent"
const cleanups: Array<() => Promise<void> | void> = []
let children = 0

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  clearSessionModel(PARENT)
  releaseAllPromptAsyncReservationsForTesting()
})

type Created = { providerID: string; id: string; variant?: string } | undefined

/** One slot per model, so that a second child of a model waits. */
function setUp() {
  const listed = (modelID: string, providerID: string) => modelID === SOL && providerID.startsWith("openai")
  const engine = spyOn(engineModels, "loadEngineModels").mockResolvedValue(listed)
  const directory = mkdtempSync(join(tmpdir(), "omo-waiting-child-"))
  const created: Created[] = []
  const awaited: Array<{ count: number; resolve: () => void }> = []
  const prompts: Array<{ id: string; model?: { providerID: string; modelID: string }; variant?: string }> = []
  const prompt = async ({ path, body }: { path: { id: string }; body: { model?: { providerID: string; modelID: string }; variant?: string } }) => {
    prompts.push({ id: path.id, model: body.model, variant: body.variant })
    for (const { count, resolve } of awaited) if (prompts.length >= count) resolve()
    return { data: {} }
  }
  const client = { session: {
    status: async () => ({ data: {} }),
    get: async ({ path }: { path: { id: string } }) => ({ data: { id: path.id, directory } }),
    create: async ({ body }: { body: { model?: Created } }) => {
      created.push(body.model)
      return { data: { id: `ses_waiting_child_${++children}` } }
    },
    messages: async () => ({ data: [] }),
    todo: async () => ({ data: [] }),
    prompt, promptAsync: prompt,
    abort: async () => ({}),
  } }
  const manager = new BackgroundManager({
    pluginContext: unsafeTestValue<PluginInput>({ directory, client }),
    config: { defaultConcurrency: 1 },
    enableParentSessionNotifications: false,
  })
  cleanups.push(async () => {
    await manager.shutdown()
    engine.mockRestore()
    rmSync(directory, { recursive: true, force: true })
  })
  const slots: ConcurrencyManager = manager["concurrencyManager"]
  const parentOn = (providerID: string) => setRunningModel(PARENT, `msg_${providerID}`, { providerID, modelID: "parent-model" })
  const launch = (input: Partial<LaunchInput>) => manager.launch({
    description: "waiting child", prompt: "work", agent: "explore", parentSessionId: PARENT, parentMessageId: "msg_parent", ...input,
  })
  /** Resolves with the first prompt a child gets, or with the one of that number. */
  const prompted = (count = 1) => new Promise<void>((resolve) => {
    if (prompts.length >= count) resolve()
    else awaited.push({ count, resolve })
  })
  return { manager, slots, created, prompts, prompted, parentOn, launch }
}

const on = (provider: string) => `${provider}/${SOL}`
const model = (providerID: string, extra: object = {}) => ({ providerID, modelID: SOL, variant: "high", ...extra })
const parentModel = (providerID: string) => ({ providerID, modelID: "parent-model" })

describe("a child that waits for a slot is placed when it starts", () => {
  test.each([
    ["off a tier its parent has left", "openai-unrestricted", "openai", "openai"],
    ["onto the tier its parent has moved to", "openai", "openai", "openai-unrestricted"],
    ["from one tier to another", "openai-prioritized", "openai", "openai-unrestricted"],
  ])("%s, with its effort and its fallbacks", async (_what, before, plain, after) => {
    const { manager, slots, created, prompts, prompted, parentOn, launch } = setUp()
    parentOn(before)
    await slots.acquire(on(before))
    const followed = before === plain ? {} : { followedFrom: plain, fallbackChain: [{ providers: [before], model: SOL, inheritedTier: before.slice(7) }] }
    const { id } = await launch({
      model: model(before, { reasoningEffort: "high" }), parentModel: parentModel(before),
      fallbackChain: [{ providers: ["openai"], model: SOL }], ...followed,
    })
    parentOn(after)
    slots.release(on(before))
    await prompted()

    expect(created).toEqual([{ providerID: after, id: SOL, variant: "high" }])
    expect(prompts.map(({ model, variant }) => ({ model, variant }))).toEqual([{ model: { providerID: after, modelID: SOL }, variant: "high" }])
    const task = manager.getTask(id)
    expect(task).toMatchObject({ status: "running", model: { providerID: after, reasoningEffort: "high" }, concurrencyKey: on(after), parentModel: { providerID: after } })
    expect(task?.attempts?.map(({ providerId }) => providerId)).toEqual([after])
    expect(task?.fallbackChain?.map(({ providers }) => providers)).toEqual([[after]])
    // The slot it waited for is free again, and it holds one of the model it runs on.
    expect([slots.tryAcquire(on(before)), slots.tryAcquire(on(after))]).toEqual([true, false])
  })

  test.each([
    ["a model a person picked", { model: model("openai", { picked: true as const }) }, "openai", "openai-unrestricted", "openai"],
    ["a tier somebody configured", { model: model("openai-unrestricted") }, "openai-prioritized", "openai", "openai-unrestricted"],
    ["a child whose parent stayed", { model: model("openai-unrestricted"), followedFrom: "openai" }, "openai-unrestricted", "openai-unrestricted", "openai-unrestricted"],
  ])("but %s stays", async (_what, input, before, after, expected) => {
    const { slots, created, prompted, parentOn, launch } = setUp()
    parentOn(before)
    await slots.acquire(on(input.model.providerID))
    await launch({ ...input, parentModel: parentModel(before) })
    parentOn(after)
    slots.release(on(input.model.providerID))
    await prompted()
    expect(created.map((entry) => entry?.providerID)).toEqual([expected])
  })

  test("waits for a slot of its new provider, and a cancel there frees everything", async () => {
    const { manager, slots, created, parentOn, launch } = setUp()
    parentOn("openai-unrestricted")
    await slots.acquire(on("openai-unrestricted"))
    await slots.acquire(on("openai"))
    const { id } = await launch({ model: model("openai-unrestricted"), followedFrom: "openai", parentModel: parentModel("openai-unrestricted") })
    parentOn("openai")
    slots.release(on("openai-unrestricted"))
    // Served once the child, which was first in line, has given the slot back.
    await slots.acquire(on("openai-unrestricted"))
    expect(created).toEqual([])
    expect(manager.getTask(id)).toMatchObject({ status: "pending", model: { providerID: "openai" }, attempts: [{ providerId: "openai" }] })

    expect(await manager.cancelTask(id, { skipNotification: true })).toBe(true)
    slots.release(on("openai"))
    await slots.acquire(on("openai"))
    expect(created).toEqual([])
  })

  test("is asked again when it gets the other slot, so it can come back", async () => {
    const { manager, slots, created, prompted, parentOn, launch } = setUp()
    parentOn("openai-unrestricted")
    await slots.acquire(on("openai-unrestricted"))
    await slots.acquire(on("openai"))
    const { id } = await launch({ model: model("openai-unrestricted"), followedFrom: "openai", parentModel: parentModel("openai-unrestricted") })
    parentOn("openai")
    slots.release(on("openai-unrestricted"))
    await slots.acquire(on("openai-unrestricted"))
    expect(manager.getTask(id)?.model?.providerID).toBe("openai")
    slots.release(on("openai-unrestricted"))
    parentOn("openai-unrestricted")
    slots.release(on("openai"))
    await prompted()
    expect(created.map((entry) => entry?.providerID)).toEqual(["openai-unrestricted"])
    expect(manager.getTask(id)?.concurrencyKey).toBe(on("openai-unrestricted"))
    expect(slots.tryAcquire(on("openai"))).toBe(true)
  })
})

test("a child launched after the last one in the queue was cancelled still starts", async () => {
  const { manager, slots, created, prompted, launch } = setUp()
  await slots.acquire(on("openai"))
  const first = await launch({ model: model("openai") })
  const second = await launch({ model: model("openai") })
  await manager.cancelTask(second.id, { skipNotification: true })
  const third = await launch({ model: model("openai") })
  slots.release(on("openai"))
  await prompted()
  expect(manager.getTask(first.id)?.status).toBe("running")
  slots.release(on("openai"))
  await prompted(2)
  expect(manager.getTask(third.id)?.status).toBe("running")
  expect(created).toHaveLength(2)
})

describe("a queued continuation is placed again when it starts", () => {
  async function queued(before: string) {
    const fixture = setUp()
    const sessionId = `ses_waiting_child_${++children}`
    const task: BackgroundTask = {
      id: `bg_${sessionId}`, sessionId, agent: "explore", status: "completed", description: "continued child", prompt: "original",
      parentSessionId: PARENT, parentMessageId: "msg_old", completedAt: new Date(), model: model(before),
    }
    fixture.manager["tasks"].set(task.id, task)
    fixture.manager["tasksByParentSession"].set(PARENT, new Set([task.id]))
    const asked: Array<string | undefined> = []
    const place: ResumeInput["place"] = async (child, parent) => {
      asked.push(parent?.providerID)
      return { model: { ...child.model!, providerID: parent!.providerID }, fallbackChain: undefined }
    }
    fixture.parentOn(before)
    await fixture.slots.acquire(on(before))
    await fixture.manager.resume({ sessionId, prompt: "go on", parentSessionId: PARENT, parentMessageId: "msg_new", parentModel: parentModel(before), place })
    expect(task.status).toBe("pending")
    return { ...fixture, task, asked, sessionId }
  }

  test("off a tier its parent has left, and its recovery record is its own", async () => {
    const { slots, prompts, prompted, parentOn, task, asked, sessionId } = await queued("openai-unrestricted")
    parentOn("openai")
    slots.release(on("openai-unrestricted"))
    await prompted()
    expect(asked).toEqual(["openai-unrestricted", "openai"])
    expect(prompts).toEqual([{ id: sessionId, model: { providerID: "openai", modelID: SOL }, variant: "high" }])
    expect(task).toMatchObject({ status: "running", concurrencyKey: on("openai"), parentModel: { providerID: "openai" } })
    expect(task.attempts?.at(-1)?.providerId).toBe("openai")
    expect(new TaskRecoveryStore().read(sessionId)?.model?.providerID).toBe("openai")
    expect([slots.tryAcquire(on("openai-unrestricted")), slots.tryAcquire(on("openai"))]).toEqual([true, false])
  })

  test("is not asked again under a parent that stayed", async () => {
    const { slots, prompts, prompted, asked } = await queued("openai-unrestricted")
    slots.release(on("openai-unrestricted"))
    await prompted()
    expect(asked).toEqual(["openai-unrestricted"])
    expect(prompts.map(({ model }) => model?.providerID)).toEqual(["openai-unrestricted"])
  })

  test("can be cancelled while it waits for a slot of its new provider", async () => {
    const { manager, slots, prompts, parentOn, task } = await queued("openai-unrestricted")
    await slots.acquire(on("openai"))
    parentOn("openai")
    slots.release(on("openai-unrestricted"))
    await slots.acquire(on("openai-unrestricted"))
    expect(task.status).toBe("pending")
    expect(await manager.cancelTask(task.id, { skipNotification: true })).toBe(true)
    slots.release(on("openai"))
    await slots.acquire(on("openai"))
    expect(prompts).toEqual([])
  })
})
