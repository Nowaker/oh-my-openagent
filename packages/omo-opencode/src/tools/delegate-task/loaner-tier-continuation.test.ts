import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PluginInput } from "@opencode-ai/plugin"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { BackgroundManager } from "../../features/background-agent"
import type { ConcurrencyManager } from "../../features/background-agent/concurrency"
import type { TaskRecovery } from "../../features/background-agent/task-recovery"
import { TaskRecoveryStore } from "../../features/background-agent/task-recovery-store"
import type { BackgroundTask } from "../../features/background-agent/types"
import { getDataDir } from "../../shared/data-path"
import * as logger from "../../shared/logger"
import { isSyntheticOrInternalOnlyTextParts, OMO_INTERNAL_INITIATOR_MARKER } from "../../shared/internal-initiator-marker"
import { releaseAllPromptAsyncReservationsForTesting } from "../../shared/prompt-async-gate"
import { registerPromptOriginClient } from "../../shared/prompt-origin"
import { clearSessionModel, getParentProvider, setParent, setRunningModel } from "../../shared/session-model-state"
import { executeBackgroundContinuation } from "./background-continuation"
import type { ExecutorContext } from "./executor-types"
import { executeSyncContinuation } from "./sync-continuation"
import { SyncResumeStore } from "./sync-resume-store"
import { __resetTimingConfig } from "./timing"

type Model = { readonly providerID: string; readonly modelID: string; readonly variant?: string }
type PromptBody = {
  readonly agent?: string
  readonly model?: Model
  readonly variant?: string
  readonly promptOptions?: unknown
  readonly parts: Array<{ type: string; text: string }>
}

const SOL = "gpt-6.2-sol"
const TIERS = ["anthropic-prioritized", "anthropic-unrestricted", "openai-prioritized", "openai-unrestricted"]
const ENGINE = ["anthropic", "openai", "anthropic-cybersec", "anthropic-restricted", ...TIERS].map((id) => ({
  id,
  models: id.startsWith("openai") ? { [SOL]: {} } : { "claude-opus-5-5": {} },
}))
const modelOn = (providerID: string): Model => ({
  providerID,
  modelID: providerID.startsWith("openai") ? SOL : "claude-opus-5-5",
})

interface Child {
  /** The provider the parent's calling message ran on; null when it cannot be read. */
  readonly parent: string | null
  /** What OMO last sent the child on: its task's model, and in the foreground its newest message. */
  readonly current: string
  /** The provider of the child's first message; null when it cannot be read. */
  readonly first: string | null
  /** The session row's model; undefined when it has none. */
  readonly stored: string | undefined
  /** Set when somebody chose another model or variant on the stored provider. */
  readonly storedModel?: { readonly id?: string; readonly variant?: string }
  readonly agentOverrides?: ExecutorContext["agentOverrides"]
  /** The provider a person picked the child's model on, as its launch recorded it. */
  readonly picked?: string
  /** Set when that record is there and cannot be read. */
  readonly brokenRecord?: true
  /** A child the foreground handed over: its background task knows no model. */
  readonly adopted?: true
  /** The tier the child's fallbacks were put on by an earlier parent. */
  readonly chainTier?: string
  /** Whether the engine takes a route for one turn; stock opencode does not. */
  readonly oneTurnRoutes?: boolean
}

const cleanups: Array<() => void | Promise<void>> = []
/* A child's recovery record belongs to the manager that wrote it, so every fixture has a child of its own. */
let children = 0

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  mock.restore()
  __resetTimingConfig()
  releaseAllPromptAsyncReservationsForTesting()
  for (let index = 1; index <= children; index++) clearSessionModel(`ses_child_${index}`)
})

function createClient(child: Child) {
  const sessionID = `ses_child_${++children}`
  if (child.picked) {
    const model = { ...modelOn(child.picked), picked: true as const }
    new SyncResumeStore().write({ version: 1, sessionId: sessionID, agent: "explore", tools: {}, model })
    cleanups.push(() => new SyncResumeStore().write({ version: 1, sessionId: sessionID, agent: "explore", tools: {} }))
  }
  const bodies: PromptBody[] = []
  const prompted = Promise.withResolvers<void>()
  const prompt = async (input: { body: PromptBody }) => {
    bodies.push(input.body)
    prompted.resolve()
    return { data: {} }
  }
  const client = {
    app: { agents: async () => ({ data: [] }) },
    config: { get: async () => ({ data: {} }), providers: async () => ({ data: { providers: ENGINE } }) },
    session: {
      get: async () => ({
        data: {
          id: sessionID,
          parentID: "ses_parent",
          directory: "/tmp",
          ...(child.stored ? { model: { id: modelOn(child.stored).modelID, providerID: child.stored, ...child.storedModel } } : {}),
        },
      }),
      messages: async (input: { query?: { order?: string; limit?: number } }) => {
        if (input.query?.order === "asc") {
          expect(input.query.limit).toBe(1)
          if (child.first === null) throw new Error("history offline")
          return { data: [{ info: { id: "msg_first", role: "user", agent: "explore", model: modelOn(child.first) } }] }
        }
        return {
          data: [{ info: { id: "msg_newest", role: "user", agent: "explore", model: modelOn(child.current) }, parts: [] }],
        }
      },
      prompt,
      promptAsync: prompt,
      abort: async () => ({}),
      status: async () => ({ data: {} }),
    },
  }
  if (child.oneTurnRoutes) registerPromptOriginClient(client)
  return { client, bodies, sessionID, prompted: prompted.promise }
}

const args = (task_id: string, run_in_background: boolean) => ({
  task_id, prompt: "go on", description: "follow up", load_skills: [], run_in_background,
})
const context = { sessionID: "ses_parent", messageID: "msg_parent", agent: "sisyphus", abort: new AbortController().signal }
const parentContext = (providerID: string | null) => ({
  sessionID: "ses_parent", messageID: "msg_parent", agent: "sisyphus", model: providerID === null ? undefined : { providerID, modelID: "parent-model" },
})
const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

async function foreground(child: Child) {
  const { client, bodies, sessionID } = createClient(child)
  const text = await executeSyncContinuation(
    args(sessionID, false), context, unsafeTestValue<ExecutorContext>({ client, agentOverrides: child.agentOverrides }), parentContext(child.parent),
    unsafeTestValue({ pollSyncSession: async () => null, fetchSyncResult: async () => ({ ok: true, textContent: "done" }) }),
  )
  return { text, bodies, sessionID }
}

function createManager(child: Child, defaultConcurrency = 5) {
  const directory = mkdtempSync(join(tmpdir(), "omo-tier-continuation-"))
  const { client, bodies, sessionID, prompted } = createClient(child)
  const manager = new BackgroundManager({
    pluginContext: unsafeTestValue<PluginInput>({ directory, client }),
    config: { defaultConcurrency },
    enableParentSessionNotifications: false,
  })
  cleanups.push(async () => {
    await manager.shutdown()
    rmSync(directory, { recursive: true, force: true })
  })
  const internals = unsafeTestValue<{
    tasks: Map<string, BackgroundTask>
    tasksByParentSession: Map<string, Set<string>>
    concurrencyManager: ConcurrencyManager
  }>(manager)
  if (child.brokenRecord) {
    new SyncResumeStore().write({ version: 1, sessionId: sessionID, agent: "explore", tools: {} })
    const path = join(getDataDir(), "omo", "sync-resume", `${createHash("sha256").update(sessionID).digest("hex")}.json`)
    writeFileSync(path, "{")
    cleanups.push(() => rmSync(path))
  }
  const model = modelOn(child.current)
  const task: BackgroundTask = {
    id: `bg_${sessionID}`, sessionId: sessionID, agent: "explore", status: "completed", description: "tier child", prompt: "original",
    parentSessionId: "ses_parent", parentMessageId: "msg_old", completedAt: new Date(), ...(child.adopted ? {} : { model: { ...model, variant: "high" } }), cwd: "/tmp",
    concurrencyGroup: `${model.providerID}/${model.modelID}`,
    fallbackChain: [
      child.chainTier
        ? { providers: [`openai-${child.chainTier}`], model: SOL, inheritedTier: child.chainTier }
        : { providers: [child.current], model: model.modelID },
      { providers: ["google"], model: "gemini-4" },
    ],
  }
  internals.tasks.set(task.id, task)
  internals.tasksByParentSession.set(task.parentSessionId, new Set([task.id]))
  const resume = () => executeBackgroundContinuation(
    args(sessionID, true), context, unsafeTestValue<ExecutorContext>({ manager, client, agentOverrides: child.agentOverrides }), parentContext(child.parent),
  )
  return { client, task, bodies, prompted, internals, resume, sessionID }
}

async function background(child: Child) {
  const fixture = createManager(child)
  const text = await fixture.resume()
  await settle()
  return { ...fixture, text }
}

const runs = [["foreground", foreground], ["background", background]] as const

describe.each(runs)("a %s task_id continuation follows the parent's tier", (_name, run) => {
  test.each([
    ["plain to tier", "openai-unrestricted", "openai", "openai-unrestricted"],
    ["tier to plain", "openai", "openai-unrestricted", "openai"],
    ["tier to tier", "openai-prioritized", "openai-unrestricted", "openai-prioritized"],
    ["across families", "anthropic-unrestricted", "openai", "openai-unrestricted"],
    ["a parent on another provider", "google", "openai-unrestricted", "openai"],
  ])("%s", async (_what, parent, child, expected) => {
    const { bodies } = await run({ parent, current: child, first: child, stored: child })
    expect(bodies).toHaveLength(1)
    expect(bodies[0]?.model).toEqual(modelOn(expected))
  })

  test("a child without a stored model follows", async () => {
    const { bodies } = await run({ parent: "openai-unrestricted", current: "openai", first: "openai", stored: undefined })
    expect(bodies[0]?.model?.providerID).toBe("openai-unrestricted")
  })

  test("a child moved before by a continuation follows again, though its row still names the first tier", async () => {
    const { bodies } = await run({ parent: "openai", current: "openai-unrestricted", first: "openai", stored: "openai" })
    expect(bodies[0]?.model?.providerID).toBe("openai")
  })

  test("another version of the stored model on the same tier changes nothing", async () => {
    const { bodies } = await run({ parent: "openai-unrestricted", current: "openai", first: "openai", stored: "anthropic" })
    expect(bodies[0]?.model?.providerID).toBe("openai-unrestricted")
  })

  test("a child someone else put on a tier stays there, on every continuation", async () => {
    const child: Child = { parent: "openai", current: "openai", first: "openai", stored: "openai-unrestricted" }
    expect((await run(child)).bodies[0]?.model?.providerID).toBe("openai-unrestricted")
    expect((await run({ ...child, current: "openai-unrestricted" })).bodies[0]?.model?.providerID).toBe("openai-unrestricted")
  })

  test.each([
    ["plain accounts", "openai-unrestricted", "openai"],
    ["a tier its parent is not on", "openai", "openai-prioritized"],
  ])("a child on a model picked on %s stays there, on every continuation", async (_what, parent, picked) => {
    const child: Child = { parent, picked, current: picked, first: picked, stored: picked }
    for (let turn = 0; turn < 2; turn++) {
      const { bodies, text } = await run(child)
      expect(bodies[0]?.model).toEqual(modelOn(picked))
      expect(text).not.toContain("instead of following")
    }
  })

  test("a child that no longer runs on its pick follows its parent", async () => {
    const child: Child = { parent: "openai-unrestricted", picked: "openai", current: "anthropic", first: "openai", stored: "openai" }
    expect((await run(child)).bodies[0]?.model).toEqual(modelOn("anthropic-unrestricted"))
  })

  test("a child whose first message cannot be read stays, and the result says so", async () => {
    const { bodies, text } = await run({ parent: "openai-unrestricted", current: "openai", first: null, stored: "openai" })
    expect(bodies[0]?.model?.providerID).toBe("openai")
    expect(text).toContain("openai-unrestricted")
  })

  test("under a parent that cannot be read a child on a tier stays, the result says so, and what the parent ran on before is forgotten", async () => {
    const child: Child = { parent: null, current: "openai-unrestricted", first: "openai-unrestricted", stored: "openai-unrestricted" }
    setParent(`ses_child_${children + 1}`, { sessionID: "ses_parent", providerID: "openai-unrestricted" })
    const { bodies, text, sessionID } = await run(child)
    expect(bodies[0]?.model?.providerID).toBe("openai-unrestricted")
    expect(text).toContain("This child stays on openai-unrestricted")
    expect(getParentProvider(sessionID)).toBeUndefined()
    const plain = await run({ parent: null, current: "openai", first: "openai", stored: "openai" })
    expect(plain.text).not.toContain("This child stays")
  })

  test.each(["anthropic-cybersec", "anthropic-restricted", "anthropic-n-dh-p20"])("a child on %s is never moved", async (providerID) => {
    const child: Child = { parent: "openai-unrestricted", current: providerID, first: providerID, stored: providerID }
    expect((await run(child)).bodies[0]?.model?.providerID).toBe(providerID)
  })

  test.each(["anthropic-cybersec", "anthropic-restricted", "anthropic-n-dh-p20"])(
    "a child stored on %s is sent there, whatever OMO last sent it on",
    async (providerID) => {
      const { bodies } = await run({ parent: "openai-unrestricted", current: "anthropic", first: "anthropic", stored: providerID })
      expect(bodies[0]?.model).toEqual(modelOn(providerID))
      const other = await run({ parent: "openai", current: "openai", first: "anthropic", stored: providerID })
      expect(other.bodies[0]?.model).toEqual(modelOn(providerID))
    },
  )

  test("a child stored on accounts of its own takes the whole stored choice, also on the provider it is on", async () => {
    const child: Child = { parent: "openai", current: "anthropic-cybersec", first: "anthropic-cybersec", stored: "anthropic-cybersec" }
    const model = await run({ ...child, storedModel: { id: "claude-mythos-5-2", variant: "max" } })
    expect(model.bodies[0]).toMatchObject({ model: { providerID: "anthropic-cybersec", modelID: "claude-mythos-5-2" }, variant: "max" })
    const variant = await run({ ...child, storedModel: { variant: "low" } })
    expect(variant.bodies[0]).toMatchObject({ model: modelOn("anthropic-cybersec"), variant: "low" })
    // Left out, the engine would put the agent's configured variant in its place.
    const plain = await run({ ...child, storedModel: { variant: "default" }, oneTurnRoutes: true })
    expect(plain.bodies[0]).toMatchObject({ variant: "default", promptOptions: { model: modelOn("anthropic-cybersec"), variant: "default" } })
    const moved = await run({ ...child, current: "anthropic", storedModel: { variant: "default" } })
    expect(moved.bodies[0]).toMatchObject({ model: modelOn("anthropic-cybersec"), variant: "default" })
  })

  test("names its route for this turn only, without the marker that would put it back on the stored one", async () => {
    const { bodies } = await run({
      parent: "openai", current: "openai-unrestricted", first: "openai-unrestricted", stored: "openai-unrestricted", oneTurnRoutes: true,
    })
    expect(bodies[0]?.promptOptions).toMatchObject({ agent: bodies[0]?.agent, model: modelOn("openai") })
    expect(bodies[0]?.model).toEqual(modelOn("openai"))
    expect(bodies[0]?.parts[0]?.text).not.toContain(OMO_INTERNAL_INITIATOR_MARKER)
  })

  test("sends stock opencode no one-turn route", async () => {
    const { bodies } = await run({ parent: "openai", current: "openai", first: "openai", stored: "openai" })
    expect(bodies[0]).not.toHaveProperty("promptOptions")
  })

  describe.each(["anthropic-cybersec", "anthropic-restricted"])("under a parent that moved to %s, which has left the tier too", (parent) => {
    test.each(["anthropic", "openai"])("a child that followed onto the tier goes back to plain %s, not to the parent's provider", async (family) => {
      const moves: unknown[] = []
      spyOn(logger, "log").mockImplementation((message: string, data?: unknown) => {
        if (message.includes("moved off a loaner tier")) moves.push(data)
      })
      const tier = `${family}-unrestricted`
      const { bodies, sessionID } = await run({ parent, current: tier, first: tier, stored: tier })
      expect(bodies[0]?.model).toEqual(modelOn(family))
      expect(moves).toEqual([{ sessionID, from: tier, to: family }])
    })

    test("a child someone else put on the tier stays", async () => {
      const { bodies } = await run({ parent, current: "openai-unrestricted", first: "openai", stored: "openai-unrestricted" })
      expect(bodies[0]?.model?.providerID).toBe("openai-unrestricted")
    })

    test("a child whose pin names the tier stays", async () => {
      const { bodies } = await run({
        parent, current: "openai-unrestricted", first: "openai-unrestricted", stored: "openai-unrestricted",
        agentOverrides: { explore: { model: `openai-unrestricted/${SOL}` } },
      })
      expect(bodies[0]?.model?.providerID).toBe("openai-unrestricted")
    })

    test.each(["anthropic", "anthropic-cybersec", "anthropic-restricted"])("a child on %s stays there", async (child) => {
      const { bodies } = await run({ parent, current: child, first: child, stored: child })
      expect(bodies[0]?.model?.providerID).toBe(child)
    })
  })

  test("a child whose configured pin names its tier keeps it", async () => {
    const { bodies } = await run({
      parent: "openai", current: "openai-unrestricted", first: "openai-unrestricted", stored: "openai-unrestricted",
      agentOverrides: { explore: { model: `openai-unrestricted/${SOL}` } },
    })
    expect(bodies[0]?.model?.providerID).toBe("openai-unrestricted")
  })

  test("only a move off a tier is logged as one", async () => {
    const moves: unknown[] = []
    spyOn(logger, "log").mockImplementation((message: string, data?: unknown) => {
      if (message.includes("moved off a loaner tier")) moves.push(data)
    })
    await run({ parent: "openai-unrestricted", current: "openai", first: "openai", stored: "openai" })
    await run({ parent: "openai", current: "openai", first: "openai", stored: "openai-unrestricted" })
    expect(moves).toEqual([])
    const { sessionID } = await run({
      parent: "openai", current: "openai-unrestricted", first: "openai-unrestricted", stored: "openai-unrestricted",
    })
    expect(moves).toEqual([{ sessionID, from: "openai-unrestricted", to: "openai" }])
  })
})

test("a background continuation still counts as OMO's own prompt, with and without one-turn routes", async () => {
  const child: Child = { parent: "openai-unrestricted", current: "openai", first: "openai", stored: "openai" }
  const stock = await background(child)
  expect(stock.bodies[0]?.parts[0]?.text).toContain(OMO_INTERNAL_INITIATOR_MARKER)
  const paired = await background({ ...child, oneTurnRoutes: true })
  expect(paired.bodies[0]?.promptOptions).toMatchObject({ variant: "high" })
  expect(isSyntheticOrInternalOnlyTextParts(paired.bodies[0]?.parts)).toBe(true)
})

describe("a background continuation of a child on a picked model", () => {
  const picked: Child = { parent: "openai-unrestricted", picked: "openai", current: "openai", first: "openai", stored: "openai" }

  test("keeps the pick of a child that the foreground handed over, and names it", async () => {
    const { bodies, task } = await background({ ...picked, adopted: true })
    expect(bodies[0]?.model).toEqual(modelOn("openai"))
    expect(task.model).toMatchObject({ ...modelOn("openai"), picked: true })
  })

  test.each([
    ["its task still names the pick", "openai", true as const],
    ["its task went along", "openai-prioritized", undefined],
  ])("goes where a person moved the child since: %s", async (_what, current, onPick) => {
    for (const parent of ["openai", "openai-unrestricted"]) {
      const { task, bodies, resume } = createManager({ ...picked, parent, current, stored: "openai-prioritized" })
      task.model = { ...modelOn(current), ...(onPick ? { picked: onPick } : {}) }
      await resume()
      await settle()
      expect(bodies.map((body) => body.model)).toEqual([modelOn("openai-prioritized")])
      expect(task.model?.picked).toBeUndefined()
    }
  })

  test.each([
    ["openai", undefined, "openai"],
    ["openai-prioritized", "prioritized", "openai-prioritized"],
    ["openai-unrestricted", "unrestricted", "openai-unrestricted"],
    ["anthropic-cybersec", undefined, "openai"],
  ])("puts its fallbacks where the parent is now, on %s, and the child stays", async (parent, inheritedTier, provider) => {
    const { bodies, task, sessionID } = await background({ ...picked, parent, chainTier: "unrestricted" })
    expect(bodies[0]?.model).toEqual(modelOn("openai"))
    expect(task.fallbackChain?.[0]).toEqual({ providers: [provider], model: SOL, ...(inheritedTier ? { inheritedTier } : {}) })
    expect(new TaskRecoveryStore().read(sessionID)?.fallbackChain).toEqual(task.fallbackChain)
  })
})

test("a child whose pick record cannot be read stays where it is, and the result says so", async () => {
  const child: Child = { parent: "openai-unrestricted", brokenRecord: true, current: "openai", first: "openai", stored: "openai" }
  const { bodies, text } = await background(child)
  expect(bodies[0]?.model).toEqual(modelOn("openai"))
  expect(text).toContain("whether a person picked its model could not be read")
})

test.each(["openai", null])("a child someone else put on a tier keeps no fallbacks on the tier its parent has left (parent now on %s)", async (parent) => {
  const child: Child = { parent, current: "openai-prioritized", first: "openai", stored: "openai-prioritized", chainTier: "unrestricted" }
  const { bodies, task } = await background(child)
  expect(bodies[0]?.model).toEqual(modelOn("openai-prioritized"))
  expect(task.fallbackChain?.[0]).toEqual({ providers: ["openai"], model: SOL })
})

describe("a background continuation that waits for a slot", () => {
  afterEach(() => clearSessionModel("ses_parent"))

  test.each([
    ["off a tier", "openai-unrestricted", "openai"],
    ["onto a tier", "openai", "openai-unrestricted"],
  ])("follows its parent %s it changed to meanwhile", async (_what, before, after) => {
    const { task, bodies, prompted, internals, resume } = createManager({ parent: before, current: "openai", first: "openai", stored: "openai" }, 1)
    const slots = internals.concurrencyManager
    await slots.acquire(`${before}/${SOL}`)
    await resume()
    expect(task).toMatchObject({ status: "pending", model: modelOn(before) })
    setRunningModel("ses_parent", "msg_step", { providerID: after, modelID: "parent-model" })
    slots.release(`${before}/${SOL}`)
    await prompted
    expect(bodies.map(({ model, variant }) => ({ model, variant }))).toEqual([{ model: modelOn(after), variant: "high" }])
    expect(task.fallbackChain?.[0]?.providers).toEqual([after])
  })

  test("goes back with its parent to where it last ran, also when its session cannot be read by then", async () => {
    const { client, task, bodies, prompted, internals, resume } = createManager({ parent: "openai-unrestricted", current: "openai", first: "openai", stored: "openai" }, 1)
    const slots = internals.concurrencyManager
    await slots.acquire(`openai-unrestricted/${SOL}`)
    await resume()
    expect(task.model).toMatchObject(modelOn("openai-unrestricted"))
    spyOn(client.session, "get").mockRejectedValueOnce(new Error("timed out"))
    setRunningModel("ses_parent", "msg_step", { providerID: "openai", modelID: "parent-model" })
    slots.release(`openai-unrestricted/${SOL}`)
    await prompted
    expect(bodies.map(({ model, variant }) => ({ model, variant }))).toEqual([{ model: modelOn("openai"), variant: "high" }])
    expect(task).toMatchObject({ concurrencyKey: `openai/${SOL}`, fallbackChain: [{ providers: ["openai"] }, { providers: ["google"] }] })
  })
})

describe("a background continuation onto another tier", () => {
  const moving: Child = { parent: "openai-unrestricted", current: "openai", first: "openai", stored: "openai" }

  test("keeps the variant and takes fallbacks, slot and recovery record along", async () => {
    const { task, bodies, sessionID, internals } = await background(moving)
    expect(bodies[0]?.variant).toBe("high")
    expect(task.model).toMatchObject({ providerID: "openai-unrestricted", modelID: SOL, variant: "high" })
    expect(task.concurrencyGroup).toBe(`openai-unrestricted/${SOL}`)
    expect(task.fallbackChain).toEqual([
      { providers: ["openai-unrestricted"], model: SOL, inheritedTier: "unrestricted" },
      { providers: ["google"], model: "gemini-4" },
    ])
    const record = new TaskRecoveryStore().read(sessionID)
    expect(record?.model?.providerID).toBe("openai-unrestricted")
    expect(record?.fallbackChain).toEqual(task.fallbackChain)
    const recovery = unsafeTestValue<{ taskRecovery: TaskRecovery }>(internals).taskRecovery
    expect((await recovery.recover(sessionID)).fallbackChain).toEqual(task.fallbackChain)
  })

  test("waits for a slot of the new provider, not of the old one", async () => {
    const { bodies, internals, resume } = createManager(moving, 1)
    await internals.concurrencyManager.acquire(`openai-unrestricted/${SOL}`)
    await resume()
    await settle()
    expect(bodies).toHaveLength(0)
    internals.concurrencyManager.release(`openai-unrestricted/${SOL}`)
    await settle()
    expect(bodies[0]?.model?.providerID).toBe("openai-unrestricted")
  })
})
