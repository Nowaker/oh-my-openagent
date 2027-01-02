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
function setUp({ notifies = false } = {}) {
  const listed = (modelID: string, providerID: string) => modelID === SOL && providerID.startsWith("openai")
  const engine = spyOn(engineModels, "loadEngineModels").mockResolvedValue(listed)
  const directory = mkdtempSync(join(tmpdir(), "omo-waiting-child-"))
  const created: Created[] = []
  /** What every session has stored. */
  const history: object[] = []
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
    messages: async () => ({ data: history }),
    todo: async () => ({ data: [] }),
    prompt, promptAsync: prompt,
    abort: async () => ({}),
  } }
  const manager = new BackgroundManager({
    pluginContext: unsafeTestValue<PluginInput>({ directory, client }),
    config: { defaultConcurrency: 1 },
    enableParentSessionNotifications: notifies,
  })
  const notices: string[] = []
  const noticed = Promise.withResolvers<void>()
  manager["queuePendingParentWake"] = (_parent: string, notice: string) => { notices.push(notice); noticed.resolve() }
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
  /** The next question for the engine's models waits; `asked` resolves once it is put. */
  const holdModels = () => {
    const [asked, answer] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    engine.mockImplementationOnce(async () => { asked.resolve(); await answer.promise; return listed })
    return { asked: asked.promise, answer: answer.resolve }
  }
  return { manager, slots, created, prompts, prompted, parentOn, launch, engine, history, holdModels, notices, noticed: noticed.promise }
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

describe("while a waiting child is placed again", () => {
  test("a cancel stops it and frees its slot", async () => {
    const { manager, slots, created, parentOn, launch, holdModels } = setUp()
    parentOn("openai-unrestricted")
    await slots.acquire(on("openai-unrestricted"))
    const { id } = await launch({ model: model("openai-unrestricted"), followedFrom: "openai", parentModel: parentModel("openai-unrestricted") })
    const models = holdModels()
    parentOn("openai-prioritized")
    slots.release(on("openai-unrestricted"))
    await models.asked
    expect(await manager.cancelTask(id, { skipNotification: true })).toBe(true)
    models.answer()
    await slots.acquire(on("openai-unrestricted"))
    expect(created).toEqual([])
    expect([slots.tryAcquire(on("openai-prioritized")), slots.tryAcquire(on("openai"))]).toEqual([true, true])
    expect(manager.getTask(id)).toMatchObject({ status: "cancelled", model: { providerID: "openai-unrestricted" } })
  })

  test("another change of its parent counts too, also when the first one leaves it where it is", async () => {
    const { manager, slots, created, prompted, parentOn, launch, holdModels } = setUp()
    parentOn("anthropic-unrestricted")
    await slots.acquire(on("openai-unrestricted"))
    const { id } = await launch({ model: model("openai-unrestricted"), followedFrom: "openai", parentModel: parentModel("anthropic-unrestricted") })
    const models = holdModels()
    parentOn("openai-unrestricted")
    slots.release(on("openai-unrestricted"))
    await models.asked
    parentOn("openai")
    models.answer()
    await prompted()
    expect(created.map((entry) => entry?.providerID)).toEqual(["openai"])
    expect(manager.getTask(id)).toMatchObject({ concurrencyKey: on("openai"), parentModel: { providerID: "openai" } })
  })

  test("it keeps the tier its parent never left while the engine's models cannot be read", async () => {
    const { slots, created, prompted, parentOn, launch, engine } = setUp()
    parentOn("anthropic-unrestricted")
    await slots.acquire(on("openai-unrestricted"))
    await launch({ model: model("openai-unrestricted"), followedFrom: "openai", parentModel: parentModel("anthropic-unrestricted") })
    engine.mockResolvedValue(() => false)
    parentOn("openai-unrestricted")
    slots.release(on("openai-unrestricted"))
    await prompted()
    expect(created.map((entry) => entry?.providerID)).toEqual(["openai-unrestricted"])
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
  /** A continuation under a parent on `before`, of a child that last ran on `ran`. */
  async function queued(before: string, ran = before, fallbackChain?: BackgroundTask["fallbackChain"]) {
    const fixture = setUp({ notifies: true })
    const sessionId = `ses_waiting_child_${++children}`
    const task: BackgroundTask = {
      id: `bg_${sessionId}`, sessionId, agent: "explore", status: "completed", description: "continued child", prompt: "original",
      parentSessionId: PARENT, parentMessageId: "msg_old", completedAt: new Date(), model: model(ran), fallbackChain, rootSessionId: "ses_waiting_root",
    }
    fixture.manager["tasks"].set(task.id, task)
    fixture.manager["tasksByParentSession"].set(PARENT, new Set([task.id]))
    const asked: Array<string | undefined> = []
    /** The provider each placement was told the child runs on. */
    const from: Array<string | undefined> = []
    const holds: Array<{ asked: () => void; answer: Promise<void> }> = []
    const place: ResumeInput["place"] = async (child, parent) => {
      asked.push(parent?.providerID)
      from.push(child.model?.providerID)
      const hold = holds.shift()
      hold?.asked()
      await hold?.answer
      return { model: { ...child.model!, providerID: parent!.providerID }, fallbackChain: undefined }
    }
    fixture.parentOn(before)
    await fixture.slots.acquire(on(before))
    const resume = (providerID: string) =>
      fixture.manager.resume({ sessionId: task.sessionId ?? sessionId, prompt: "go on", parentSessionId: PARENT, parentMessageId: "msg_new", parentModel: parentModel(providerID), place })
    await resume(before)
    expect(task.status).toBe("pending")
    const holdPlacement = () => {
      const [asked, answer] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
      holds.push({ asked: asked.resolve, answer: answer.promise })
      return { asked: asked.promise, answer: answer.resolve }
    }
    return { ...fixture, task, asked, from, holdPlacement, resume, sessionId }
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

  test("tells its parent when it cannot be stored under its new provider, and can be continued from where it last ran", async () => {
    const { manager, slots, prompts, prompted, parentOn, task, from, resume, notices, noticed } = await queued("openai-unrestricted", "openai-prioritized")
    manager["rootDescendantCounts"].set("ses_waiting_root", 2)
    const persist = spyOn(manager["taskRecovery"], "persist").mockRejectedValueOnce(new Error("ownership decision already in progress"))
    parentOn("openai")
    slots.release(on("openai-unrestricted"))
    await noticed
    persist.mockRestore()
    expect(task).toMatchObject({ status: "interrupt", pendingResume: undefined, error: expect.stringContaining("ownership decision already in progress") })
    expect(notices).toEqual([expect.stringContaining(task.id)])
    expect(prompts).toEqual([])
    // A continuation that never started was not counted as running.
    expect(manager["rootDescendantCounts"].get("ses_waiting_root")).toBe(2)

    await resume("openai")
    await prompted()
    expect(from).toEqual(["openai-prioritized", "openai-prioritized", "openai-prioritized"])
    expect(slots.tryAcquire(on("openai-unrestricted"))).toBe(true)
  })

  test("is placed from where the child last ran, after a cancel too", async () => {
    const { manager, slots, prompted, parentOn, task, from, resume } = await queued("openai-unrestricted", "openai")
    await manager.cancelTask(task.id, { skipNotification: true })
    parentOn("openai")
    slots.release(on("openai-unrestricted"))
    await resume("openai")
    await prompted()
    expect(from).toEqual(["openai", "openai"])
    expect(task).toMatchObject({ status: "running", concurrencyKey: on("openai") })
  })

  test("once started is where the child last ran", async () => {
    const { manager, slots, prompted, task, from, resume } = await queued("openai-unrestricted", "openai")
    slots.release(on("openai-unrestricted"))
    await prompted()
    await manager.cancelTask(task.id, { skipNotification: true })
    await slots.acquire(on("openai-unrestricted"))
    await resume("openai-unrestricted")
    expect(from).toEqual(["openai", "openai-unrestricted"])
  })

  test("once cancelled leaves no trace after a run a person's prompt started, which then moved to a fallback", async () => {
    const { manager, prompted, history, task, from, resume, sessionId } =
      await queued("openai-unrestricted", "openai", [{ providers: ["openai-prioritized"], model: SOL }])
    await manager.cancelTask(task.id, { skipNotification: true })
    const begun = Promise.withResolvers<void>()
    const begin = manager["beginTaskRun"].bind(manager)
    manager["beginTaskRun"] = (...run) => { begin(...run); begun.resolve() }
    const created = Date.now() + 1
    const asked = { id: "msg_person", sessionID: sessionId, role: "user", time: { created } }
    history.push({ info: asked, parts: [{ type: "text", text: "and this" }] })
    const updated = (info: object) => manager.handleEvent(unsafeTestValue({ type: "message.updated", properties: { sessionID: sessionId, info } }))
    updated(asked)
    const answer = { id: "msg_answer", sessionID: sessionId, role: "assistant", parentID: "msg_person", time: { created: created + 1 } }
    updated(answer)
    await begun.promise
    expect(task).toMatchObject({ status: "running", model: { providerID: "openai" } })

    updated({ ...answer, error: { name: "APIError", data: { message: "No account", statusCode: 503 } } })
    await prompted()
    expect(task).toMatchObject({ status: "running", model: { providerID: "openai-prioritized" } })
    await manager.cancelTask(task.id, { skipNotification: true })
    await resume("openai-unrestricted")
    expect(from).toEqual(["openai", "openai-prioritized"])
  })

  test("can be cancelled while it is placed again", async () => {
    const { manager, slots, prompts, parentOn, task, holdPlacement } = await queued("openai-unrestricted")
    const placement = holdPlacement()
    parentOn("openai")
    slots.release(on("openai-unrestricted"))
    await placement.asked
    expect(await manager.cancelTask(task.id, { skipNotification: true })).toBe(true)
    placement.answer()
    await slots.acquire(on("openai-unrestricted"))
    expect(slots.tryAcquire(on("openai"))).toBe(true)
    expect(prompts).toEqual([])
    expect(task).toMatchObject({ status: "cancelled", model: { providerID: "openai-unrestricted" } })
  })

  test("follows another change of its parent while it is placed again", async () => {
    const { slots, prompts, prompted, parentOn, asked, from, holdPlacement } = await queued("openai-unrestricted", "openai")
    const placement = holdPlacement()
    parentOn("openai-prioritized")
    slots.release(on("openai-unrestricted"))
    await placement.asked
    parentOn("openai")
    placement.answer()
    await prompted()
    expect(asked).toEqual(["openai-unrestricted", "openai-prioritized", "openai"])
    expect(from).toEqual(["openai", "openai", "openai"])
    expect(prompts.map(({ model }) => model?.providerID)).toEqual(["openai"])
  })
})
