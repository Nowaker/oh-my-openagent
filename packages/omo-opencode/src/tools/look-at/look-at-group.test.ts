import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import type { PluginInput } from "@opencode-ai/plugin"
import type { ToolContext } from "@opencode-ai/plugin/tool"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { noticeField, noticeJobs } from "@oh-my-opencode/utils/background-notice"
import { awaitWithinTestBudget } from "../../../../../test-support/test-deadline"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { BackgroundManager } from "../../features/background-agent"
import { releaseAllPromptAsyncReservationsForTesting } from "../../shared/prompt-async-gate"
import { ProviderPinRegistry } from "../../shared/provider-pin-registry"
import { clearSessionModel, setRunningModel } from "../../shared/session-model-state"
import type { LookAtSettings } from "./look-at-models"
import { createLookAt } from "./tools"

type Part = { readonly type: string; readonly text?: string; readonly url?: string; readonly mime?: string }
type Body = { readonly noReply?: boolean; readonly parts: Part[]; readonly tools?: Record<string, boolean>; readonly variant?: string
  readonly model?: { readonly providerID: string; readonly modelID: string } }
type Row = { readonly info: Record<string, unknown>; readonly parts: Part[] }

const SOL = "openai/gpt-6.2-sol"
const OPUS = "anthropic/claude-opus-5-6"
const PINS: LookAtSettings["provider_models"] = {
  openai: { agents: { "multimodal-looker": { model: SOL, variant: "medium" } } },
  anthropic: { agents: { "multimodal-looker": { model: OPUS, variant: "high" } } },
}
const reads = (input: object) => ({ variants: { medium: {}, high: {} }, capabilities: { input: { text: true, ...input } } })
const PROVIDERS = [
  { id: "openai", models: { "gpt-6.2-sol": reads({ image: true, pdf: false }), "gpt-6-luna": reads({ image: true }) } },
  { id: "anthropic", models: { "claude-opus-5-6": reads({ image: true, pdf: true }) } },
  { id: "openai-unrestricted", models: { "gpt-6.2-sol": reads({ image: true }) } },
  { id: "anthropic-unrestricted", models: { "claude-opus-5-6": reads({ image: true }) } },
]

const disposals: Array<() => Promise<void> | void> = []
afterEach(async () => {
  setSystemTime()
  for (const dispose of disposals.splice(0)) await dispose()
  releaseAllPromptAsyncReservationsForTesting()
})

/** look_at with a real background manager, on an engine whose sessions do only what the test tells them to. */
function rig(settings: LookAtSettings = {}, { callerProvider = "anthropic" } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "omo-look-group-"))
  const parent = `ses_parent_${basename(directory)}`
  const picture = join(directory, "page.png")
  writeFileSync(picture, "pixels")
  const sessions = new Map<string, Row[]>([[parent, []]])
  const busy = new Set<string>()
  const paused = new Map<string, string>()
  const prompted = new Map<string, { readonly id: string; readonly body: Body }>()
  const waiting = new Map<string, PromiseWithResolvers<void>>()
  const notices: { readonly text: string; readonly noReply: boolean }[] = []
  const noticed = Promise.withResolvers<void>()
  const alone: Body[] = []
  const stopped = new Map<string, PromiseWithResolvers<void>>()
  const signal = <T extends Map<string, PromiseWithResolvers<void>>>(signals: T, key: string) => {
    const known = signals.get(key) ?? Promise.withResolvers<void>()
    signals.set(key, known)
    return known
  }
  const engine: { alone: "answers" | "hangs" | "unknown"; runsOn?: string; creates: boolean; stops: boolean } = { alone: "answers", creates: true, stops: true }
  const created = Promise.withResolvers<void>()
  const live = { settings: { provider_models: PINS, ...settings } }
  const client = {
    app: { agents: async () => ({ data: [{ name: "multimodal-looker", model: { providerID: "openai", modelID: "gpt-6-luna" }, variant: "medium" }] }) },
    config: { providers: async () => ({ data: { providers: PROVIDERS } }) },
    session: {
      message: async () => ({ data: { info: { id: "msg_call", role: "assistant", providerID: callerProvider, modelID: "claude-opus-5-6" } } }),
      create: async () => {
        if (!engine.creates) await created.promise
        const id = `ses_look_${sessions.size}_${basename(directory)}`
        sessions.set(id, [])
        return { data: { id } }
      },
      get: async ({ path }: { path: { id: string } }) => ({ data: { id: path.id, directory } }),
      status: async () => ({ data: Object.fromEntries([...busy].map((id) => [id, paused.has(id)
        ? { type: "idle", paused: { at: 1, state: "paused", reason: paused.get(id), source: { kind: "api" } } } : { type: "busy" }])) }),
      messages: async ({ path }: { path: { id: string } }) => ({ data: [...(sessions.get(path.id) ?? [])] }),
      todo: async () => ({ data: [] }),
      abort: async ({ path }: { path: { id: string } }) => {
        busy.delete(path.id)
        signal(stopped, path.id).resolve()
        return engine.stops ? { data: true } : { error: { name: "UnknownError" } }
      },
      prompt: async ({ path, body, signal: limit }: { path: { id: string }; body: Body; signal: AbortSignal }) => {
        alone.push(body)
        if (engine.alone === "unknown") throw new Error("Model not found: openai/gpt-6.2-sol. Did you mean: gpt-6-luna?")
        if (engine.alone === "hangs") {
          busy.add(path.id)
          await new Promise((_, reject) => limit.addEventListener("abort", () => reject(limit.reason)))
        }
        const [providerID, modelID] = engine.runsOn?.split("/") ?? [body.model?.providerID, body.model?.modelID]
        sessions.get(path.id)?.push(answerOf({ providerID, modelID }, "looked alone"))
        return { data: {} }
      },
      promptAsync: async ({ path, body }: { path: { id: string }; body: Body }) => {
        if (path.id === parent) {
          const text = body.parts.map((part) => part.text ?? "").join("\n")
          notices.push({ text, noReply: body.noReply === true })
          noticed.resolve()
          const id = `msg_${notices.length}`
          sessions.get(parent)?.push({ info: { id, sessionID: parent, role: "user", time: { created: Date.now() } }, parts: body.parts })
          return { data: {} }
        }
        busy.add(path.id)
        const model = `${body.model?.providerID}/${body.model?.modelID}`
        prompted.set(model, { id: path.id, body })
        signal(waiting, model).resolve()
        return { data: {} }
      },
    },
  }
  const input = unsafeTestValue<PluginInput>({ client, directory })
  const manager = new BackgroundManager({ pluginContext: input })
  const tool = createLookAt(input, { providerModels: PINS, manager, loadSettings: () => live.settings })
  const call = new AbortController()
  disposals.push(async () => {
    await manager.shutdown()
    rmSync(directory, { recursive: true, force: true })
  })
  const look = async (args: object = {}, sessionDirectory = directory) =>
    String(await tool.execute(
      unsafeTestValue({ file_path: picture, goal: "find faults", ...args }),
      unsafeTestValue<ToolContext>({ sessionID: parent, messageID: "msg_call", agent: "sisyphus", directory: sessionDirectory, worktree: sessionDirectory, abort: call.signal, metadata: () => {}, ask: async () => {} }),
    ))
  const settled = () => manager["notificationQueueByParent"].get(parent)
  const taskOf = async (model: string) => {
    await awaitWithinTestBudget(signal(waiting, model).promise, `${model} to be asked`)
    const session = prompted.get(model)?.id ?? ""
    const task = manager.findBySession(session)
    const live = task && manager["tasks"].get(task.id)
    if (!live) throw new Error(`no task for ${model}`)
    return { session, task: live }
  }
  return {
    directory, parent, picture, manager, look, notices, alone, prompted, call, busy, paused, live, engine, created, stopped, noticed: noticed.promise,
    asked: async (model: string) => {
      await taskOf(model)
      return prompted.get(model)?.body
    },
    /** The model writes its report and ends its turn; `as` is the model the engine ran it on. */
    answers: async (model: string, text: string, as = model) => {
      const { session, task } = await taskOf(model)
      const [providerID, modelID] = as.split("/")
      sessions.get(session)?.push(answerOf({ providerID, modelID }, text))
      busy.delete(session)
      await manager["tryCompleteTask"](task, "test")
      await settled()
    },
    fails: async (model: string, error: string) => {
      const { session, task } = await taskOf(model)
      busy.delete(session)
      await manager["failCrashedTask"](task, error)
      await settled()
    },
    sessionStopped: async (model: string) => {
      const { session } = await taskOf(model)
      await awaitWithinTestBudget(signal(stopped, session).promise, `${model}'s session to be stopped`)
      await settled()
    },
    personStops: () => {
      const created = Date.now()
      const info = { id: "msg_stopped", sessionID: parent, role: "assistant", parentID: "msg_asked", time: { created, completed: created },
        error: { name: "MessageAbortedError", data: { cause: "cancel", requester: "tui" } } }
      sessions.get(parent)?.push({ info: { id: "msg_asked", sessionID: parent, role: "user", time: { created } }, parts: [{ type: "text", text: "look" }] }, { info, parts: [] })
      manager.handleEvent({ type: "message.updated", properties: { sessionID: parent, info } })
    },
    flush: async () => {
      await settled()
      await manager["flushPendingParentWake"](parent)
    },
  }
}

function answerOf(model: { providerID?: string; modelID?: string } | undefined, text: string): Row {
  const created = Date.now()
  return { info: { role: "assistant", ...model, finish: "stop", time: { created, completed: created } }, parts: [{ type: "text", text }] }
}

const entries = (notice: string) => noticeJobs(notice).map(({ fields: { status, model, asked, error } }) => ({ status, model, asked, error }))

describe("look_at with several models", () => {
  test("every listed model gets the same files and goal at once, and one notice brings every report whole", async () => {
    const r = rig()
    const long = "fault ".repeat(3_000).trim()

    const reply = await r.look({ models: ["openai", OPUS] })
    const [sol, opus] = [await r.asked(SOL), await r.asked(OPUS)]
    rmSync(r.picture)

    expect(reply).toStartWith("2 of 2 models are looking")
    expect(sol?.variant).toBe("medium")
    expect(opus?.variant).toBe("default")
    expect(sol?.parts).toEqual(opus?.parts ?? [])
    expect(sol?.parts[1]).toMatchObject({ type: "file", mime: "image/png", url: `data:image/png;base64,${Buffer.from("pixels").toString("base64")}` })
    expect(sol?.tools).toMatchObject({ read: false, task: false, look_at: false, call_omo_agent: false })

    await r.answers(SOL, long)
    await r.flush()
    expect(r.notices).toEqual([])

    await r.answers(OPUS, "nothing wrong")
    await r.flush()
    expect(r.notices).toHaveLength(1)
    const [notice] = r.notices
    expect(notice?.noReply).toBe(false)
    expect(noticeField(notice?.text ?? "", "answered")).toBe("2 of 2 models")
    expect(entries(notice?.text ?? "")).toEqual([
      { status: "completed", model: SOL, asked: undefined, error: undefined },
      { status: "completed", model: OPUS, asked: undefined, error: undefined },
    ])
    expect(notice?.text).toContain(long)
    expect(notice?.text).toContain("nothing wrong")
  })

  test("the group's notice starts a turn while other work of the caller still runs", async () => {
    const r = rig()
    await r.look({ models: ["openai", "anthropic"] })
    await r.asked(SOL)
    const task = r.manager.findBySession(r.prompted.get(SOL)?.id ?? "")
    r.manager["addTask"]({ id: "bg_other", sessionId: "ses_other", parentSessionId: task?.parentSessionId ?? "", parentMessageId: "msg",
      description: "other", prompt: "", agent: "explore", status: "running", startedAt: new Date() })
    r.busy.add("ses_other")
    await r.answers(SOL, "a")
    await r.answers(OPUS, "b")
    await r.flush()
    expect(r.notices.map(({ noReply }) => noReply)).toEqual([false])
  })

  test("a report stands under the model that wrote it, beside the one that was asked", async () => {
    const r = rig()
    await r.look({ models: ["openai", "anthropic"] })
    await r.answers(SOL, "a", "openai/gpt-6-luna")
    await r.answers(OPUS, "b")
    await r.flush()
    expect(entries(r.notices[0]?.text ?? "")[0]).toMatchObject({ model: "openai/gpt-6-luna", asked: `${SOL} medium` })
  })

  test("a model that hangs is stopped when its time is up, and the other report still comes", async () => {
    const r = rig({ look_at: { timeout_seconds: 0.05 } })
    await r.look({ models: ["openai", "anthropic"] })
    await r.answers(OPUS, "the button is missing")
    await r.sessionStopped(SOL)
    await r.flush()
    expect(r.notices).toHaveLength(1)
    const text = r.notices[0]?.text ?? ""
    expect(noticeField(text, "answered")).toBe("1 of 2 models")
    expect(entries(text)).toEqual([
      { status: "completed", model: OPUS, asked: undefined, error: undefined },
      { status: "failed", model: undefined, asked: `${SOL} medium`, error: expect.stringContaining("timed out after 0.05 seconds") },
    ])
    expect(text).toContain("the button is missing")
  })

  test.each([
    ["one", ["the account is spent"], "1 of 2 models"],
    ["every", ["the account is spent", "overloaded"], "0 of 2 models"],
  ])("when %s model fails, the one notice says so with the reason", async (_name, errors, answered) => {
    const r = rig()
    await r.look({ models: ["openai", "anthropic"] })
    await r.fails(SOL, errors[0] ?? "")
    if (errors[1]) await r.fails(OPUS, errors[1])
    else await r.answers(OPUS, "fine")
    await r.flush()
    expect(r.notices).toHaveLength(1)
    const text = r.notices[0]?.text ?? ""
    expect(r.notices[0]?.noReply).toBe(false)
    expect(noticeField(text, "answered")).toBe(answered)
    expect(entries(text).flatMap(({ error }) => error ?? [])).toEqual(errors)
  })

  test("a model that ends without a report doesn't count as answered", async () => {
    const r = rig()
    await r.look({ models: ["openai", "anthropic"] })
    await r.answers(SOL, "  ")
    await r.answers(OPUS, "fine")
    await r.flush()
    const text = r.notices[0]?.text ?? ""
    expect(noticeField(text, "answered")).toBe("1 of 2 models")
    expect(entries(text)[0]).toMatchObject({ status: "failed", asked: `${SOL} medium`, error: expect.stringContaining("no report") })
  })

  test.each(["waits for its turn", "gets no session"])("the notice also comes when a look %s until the time is up", async (why) => {
    const r = rig({ look_at: { timeout_seconds: 0.2 } })
    if (why === "gets no session") r.engine.creates = false
    else for (const model of [`${SOL}`, OPUS]) for (let slot = 0; slot < 5; slot++) await r.manager.acquireSyncSubagentConcurrency(`look_at:${model}`)
    await r.look({ models: ["openai", "anthropic"] })
    await awaitWithinTestBudget(r.noticed, "the group's notice")
    expect(r.notices).toHaveLength(1)
    expect(noticeField(r.notices[0]?.text ?? "", "answered")).toBe("0 of 2 models")
    expect(entries(r.notices[0]?.text ?? "").map(({ error }) => error)).toEqual(Array(2).fill(expect.stringContaining("before its session had started")))
  })

  test("a look that cannot be started is named in the notice of the others", async () => {
    const r = rig()
    const launch = r.manager.launch.bind(r.manager)
    r.manager.launch = async (input) => {
      if (input.model?.providerID === "openai") throw new Error("too many subagents")
      return launch(input)
    }
    expect(await r.look({ models: ["openai", "anthropic"] })).toContain("too many subagents")
    await r.answers(OPUS, "fine")
    await r.flush()
    expect(noticeField(r.notices[0]?.text ?? "", "answered")).toBe("1 of 2 models")
    expect(noticeField(r.notices[0]?.text ?? "", "not_asked")).toContain("too many subagents")
  })

  test("a look waits for no slot of its model's subtasks", async () => {
    const r = rig()
    for (let slot = 0; slot < 5; slot++) await r.manager.acquireSyncSubagentConcurrency(SOL)
    await r.look({ models: ["openai", "anthropic"] })
    expect(await r.asked(SOL)).toBeDefined()
  })

  test.each([
    ["a provider's own model leaves the tier", { models: ["openai", "anthropic"] }, {}, "anthropic-unrestricted", "anthropic", "openai-unrestricted/gpt-6.2-sol", SOL],
    ["the default's model leaves the tier", {}, { look_at: { default_models: "both_providers" } }, "anthropic-unrestricted", "anthropic", "openai-unrestricted/gpt-6.2-sol", SOL],
    ["a provider's own model follows onto the tier", { models: ["openai", "anthropic"] }, {}, "anthropic", "anthropic-unrestricted", SOL, "openai-unrestricted/gpt-6.2-sol"],
    ["an exact model stays as written", { models: [SOL, "anthropic"] }, {}, "anthropic", "anthropic-unrestricted", SOL, SOL],
  ] as const)("while a look waits for its turn and its caller moves, %s", async (_what, args, settings, before, after, waitsOn, runsOn) => {
    const r = rig(settings, { callerProvider: before })
    const moveTo = (providerID: string) => setRunningModel(r.parent, `msg_${providerID}`, { providerID, modelID: "claude-opus-5-6" })
    disposals.push(() => clearSessionModel(r.parent))
    moveTo(before)
    for (let slot = 0; slot < 5; slot++) await r.manager.acquireSyncSubagentConcurrency(`look_at:${waitsOn}`)
    await r.look(args)
    moveTo(after)
    r.manager.releaseSyncSubagentConcurrency(`look_at:${waitsOn}`)
    expect(await r.asked(runsOn)).toBeDefined()
    expect([...r.prompted.keys()].filter((model) => model.startsWith("openai"))).toEqual([runsOn])
  })

  test("a call the person stops before it returns leaves no look and no notice behind", async () => {
    const r = rig()
    const launch = r.manager.launch.bind(r.manager)
    r.manager.launch = async (input) => {
      const task = await launch(input)
      r.call.abort(new Error("stopped"))
      return task
    }
    expect(await r.look({ models: ["openai", "anthropic"] })).toStartWith("Error:")
    await r.flush()
    expect(r.manager.getRunningTasks()).toEqual([])
    expect(r.notices).toEqual([])
  })

  test.each([
    ["before the last model answered, the notice comes as any result after a Stop", false],
    ["after the last one answered, the notice is stored without a turn", true],
  ])("when the person stops the caller %s", async (_when, afterTheLast) => {
    const r = rig()
    await r.look({ models: ["openai", "anthropic"] })
    await r.answers(SOL, "a")
    if (!afterTheLast) r.personStops()
    // The Stop and the answer must not fall into the same millisecond.
    setSystemTime(Date.now() + 1_000)
    await r.answers(OPUS, "b")
    setSystemTime(Date.now() + 1_000)
    if (afterTheLast) r.personStops()
    await r.flush()
    await r.flush()
    expect(r.notices.map(({ noReply }) => noReply)).toEqual([afterTheLast])
  })

  test("a paused look is not announced; the one notice names the pause once its time is up", async () => {
    const r = rig({ look_at: { timeout_seconds: 0.5 } })
    await r.look({ models: ["openai", "anthropic"] })
    await r.asked(SOL)
    r.paused.set(r.prompted.get(SOL)?.id ?? "", "no account can serve it")
    await r.manager["pollRunningTasks"]()
    await r.flush()
    expect(r.notices).toEqual([])
    await r.answers(OPUS, "fine")
    await r.sessionStopped(SOL)
    await r.flush()
    expect(r.notices).toHaveLength(1)
    expect(entries(r.notices[0]?.text ?? "")[1]?.error).toContain("no account can serve it")
  })
})

describe("look_at's named models", () => {
  test.each([
    ["an unknown provider", ["google"], '"google": neither a provider'],
    ["a model this machine does not have", ["openai/gpt-9"], "openai/gpt-9 is not available on this machine"],
    ["several, each with its reason", ["openai/gpt-9", "acme/seer"], "gpt-9 is not available on this machine\n- \"acme/seer\""],
    ["a provider this machine does not have", ["acme/seer"], "acme/seer is not available on this machine"],
    ["an effort the model does not have", [`${SOL} extreme`], 'has no variant "extreme"'],
    ["nothing", [], "'models' is empty"],
  ])("refuse %s by its name, and nobody looks", async (_name, models, reason) => {
    const r = rig()
    const reply = await r.look({ models })
    expect(reply).toStartWith("Error:")
    expect(reply).toContain(reason)
    expect([r.alone.length, r.prompted.size]).toEqual([0, 0])
  })

  test("one that cannot read the file is left out by its name, and the other looks", async () => {
    const r = rig()
    const pdf = join(r.directory, "report.pdf")
    writeFileSync(pdf, "%PDF")
    const reply = await r.look({ models: ["openai", "anthropic"], file_path: pdf })
    expect(reply).toStartWith("looked alone\n\nNot asked:")
    expect(reply).toContain(`${SOL} cannot read pdf input`)
    expect(r.alone.map(({ model }) => model?.modelID)).toEqual(["claude-opus-5-6"])
  })

  test("the notice names one that could not be asked, beside the reports of the others", async () => {
    const r = rig()
    expect(await r.look({ models: ["openai", "openai/gpt-9", "anthropic"] })).toStartWith("2 of 3 models are looking")
    await r.answers(SOL, "a")
    await r.answers(OPUS, "b")
    await r.flush()
    expect(noticeField(r.notices[0]?.text ?? "", "answered")).toBe("2 of 3 models")
    expect(noticeField(r.notices[0]?.text ?? "", "not_asked")).toContain("openai/gpt-9 is not available on this machine")
  })

  test("an exact model stays on its provider under a caller on a loaner tier, and a provider's own model follows the caller", async () => {
    const r = rig({}, { callerProvider: "anthropic-unrestricted" })
    await r.look({ models: [SOL, "anthropic"] })
    await Promise.all([r.asked(SOL), r.asked("anthropic-unrestricted/claude-opus-5-6")])
    await r.look({ models: [SOL] })
    expect(r.alone.map(({ model }) => model?.providerID)).toEqual(["openai"])
  })

  test.each([[["anthropic", `${OPUS} high`]], [[`${OPUS} high`, "anthropic"]]])("%p is one model where the caller leaves the pin on its provider, and two on a loaner tier", async (models) => {
    const plain = rig()
    expect(await plain.look({ models })).toBe("looked alone")
    expect(plain.alone.map(({ model }) => model?.providerID)).toEqual(["anthropic"])

    const tier = rig({}, { callerProvider: "anthropic-unrestricted" })
    expect(await tier.look({ models })).toStartWith("2 of 2 models are looking")
    await Promise.all([tier.asked(OPUS), tier.asked("anthropic-unrestricted/claude-opus-5-6")])
  })

  test("one that the engine doesn't know is not replaced by the one it suggests", async () => {
    const r = rig()
    r.engine.alone = "unknown"
    const reply = await r.look({ models: [SOL] })
    expect(reply).toStartWith("Error:")
    expect(reply).toContain(`on ${SOL}: Model not found`)
    expect(r.alone).toHaveLength(1)
  })

  test("with one entry the caller waits for the answer, on exactly that model", async () => {
    const r = rig()
    expect(await r.look({ models: [`${SOL} high`] })).toBe("looked alone")
    expect(r.alone.map(({ model, variant }) => ({ model, variant }))).toEqual([{ model: { providerID: "openai", modelID: "gpt-6.2-sol" }, variant: "high" }])
  })

  test("with one entry the answer says when another model wrote it", async () => {
    const r = rig()
    r.engine.runsOn = "openai/gpt-6-luna"
    const reply = await r.look({ models: ["openai"] })
    expect(reply).toStartWith("looked alone\n\n")
    expect(reply).toContain("openai/gpt-6-luna")
  })

  test.each([[true, "was stopped"], [false, "was asked to stop"]])("one that hangs alone is stopped when its time is up, and the call names who wasn't asked (stop confirmed: %p)", async (stops, said) => {
    const r = rig({ look_at: { timeout_seconds: 0.05 } })
    Object.assign(r.engine, { alone: "hangs", stops })
    const reply = await r.look({ models: ["openai", "openai/gpt-9"] })
    expect(reply).toContain("timed out after 0.05 seconds")
    expect(reply).toContain(said)
    expect(reply).toContain("Not asked:\n- \"openai/gpt-9\"")
    expect(r.stopped.size).toBe(1)
  })

  test("one alone whose session comes only after the time is up is never asked", async () => {
    const r = rig({ look_at: { timeout_seconds: 0.05 } })
    r.engine.creates = false
    const reply = await r.look({ models: ["openai", "openai/gpt-9"] })
    expect(reply).toContain("timed out after 0.05 seconds (look_at.timeout_seconds) before the model was asked")
    expect(reply).toContain("Not asked:")
    r.created.resolve()
    await Bun.sleep(0)
    expect(r.alone).toEqual([])
  })

  test("the same model listed twice looks once", async () => {
    const r = rig()
    expect(await r.look({ models: ["openai", `${SOL} medium`] })).toBe("looked alone")
    expect(r.alone).toHaveLength(1)
  })

  test("models and provider together are refused", async () => {
    const r = rig()
    expect(await r.look({ models: ["openai"], provider: "anthropic" })).toContain("not both")
  })

  test("no fallback or override hook may move a look to another model", async () => {
    const r = rig()
    await r.look({ models: ["openai", OPUS] })
    await Promise.all([r.asked(SOL), r.asked(OPUS)])
    expect([SOL, OPUS].map((model) => ProviderPinRegistry.get(r.prompted.get(model)?.id ?? ""))).toEqual(["openai", "anthropic"])
  })
})

describe("look_at.default_models", () => {
  const LUNA = { providerID: "openai", modelID: "gpt-6-luna" }
  const model = (name: string) => ({ providerID: name.split("/")[0], modelID: name.split("/")[1] })

  test.each([
    ["nothing is set", undefined, "anthropic", LUNA],
    ["it is the configured model", "configured", "anthropic", LUNA],
    ["it is the caller's provider, for a Claude session", "caller_provider", "anthropic", model(OPUS)],
    ["it is the caller's provider, for a GPT session", "caller_provider", "openai", model(SOL)],
  ] as const)("when %s, one model looks in the call", async (_name, default_models, callerProvider, expected) => {
    const r = rig({ look_at: { default_models } }, { callerProvider })
    expect(await r.look()).toBe("looked alone")
    expect(r.alone.map((body) => body.model)).toEqual([expected])
  })

  test("a caller on a provider without pins gets the configured model, and the reason", async () => {
    const r = rig({ look_at: { default_models: "caller_provider" } }, { callerProvider: "acme" })
    const reply = await r.look()
    expect(r.alone.map((body) => body.model)).toEqual([LUNA])
    expect(reply).toStartWith("looked alone\n\n")
    expect(reply).toContain("acme")
  })

  test("both providers look together, from the call after the setting changed", async () => {
    const r = rig()
    expect(await r.look()).toBe("looked alone")
    r.live.settings = { ...r.live.settings, look_at: { default_models: "both_providers" } }
    expect(await r.look()).toStartWith("2 of 2 models are looking")
    await Promise.all([r.asked(SOL), r.asked(OPUS)])
  })

  test("the provider that can read the file looks alone when the other cannot, and the answer says so", async () => {
    const r = rig({ look_at: { default_models: "both_providers" } })
    const pdf = join(r.directory, "report.pdf")
    writeFileSync(pdf, "%PDF")
    const reply = await r.look({ file_path: pdf })
    expect(r.alone.map((body) => body.model)).toEqual([model(OPUS)])
    expect(reply).toContain(`${SOL} cannot read pdf input`)
  })

  test("a call that names its provider is not changed by it", async () => {
    const r = rig({ look_at: { default_models: "both_providers" } })
    expect(await r.look({ provider: "openai" })).toBe("looked alone")
    expect(r.alone.map((body) => body.model)).toEqual([model(SOL)])
  })
})

describe("look_at.project_defaults", () => {
  /** Two repositories with similar names, and a worktree of the first that lies outside of it, as Git lays them out. */
  function projects() {
    const root = mkdtempSync(join(tmpdir(), "omo-look-projects-"))
    disposals.push(() => rmSync(root, { recursive: true, force: true }))
    const at = (...path: string[]) => join(root, ...path)
    for (const path of [["shop", "app", "views"], ["shop-x", ".git"], ["shop", ".git", "worktrees", "fix"], ["elsewhere", "fix", "app"]]) mkdirSync(at(...path), { recursive: true })
    writeFileSync(at("elsewhere", "fix", ".git"), `gitdir: ${at("shop", ".git", "worktrees", "fix")}\n`)
    writeFileSync(at("shop", ".git", "worktrees", "fix", "gitdir"), `${at("elsewhere", "fix", ".git")}\n`)
    writeFileSync(at("shop", ".git", "worktrees", "fix", "commondir"), "../..\n")
    symlinkSync(root, at("link"))
    return at
  }
  const isBoth = (reply: string) => reply.startsWith("2 of 2 models are looking")

  test.each([
    ["the project itself", ["shop"], true],
    ["a folder in it", ["shop", "app"], true],
    ["a worktree of it that lies elsewhere", ["elsewhere", "fix"], true],
    ["a folder in that worktree", ["elsewhere", "fix", "app"], true],
    ["a closer folder with a row of its own", ["shop", "app", "views"], false],
    ["a neighbour with a similar name", ["shop-x"], false],
    ["the folder above", [], false],
  ])("in %s", async (_name, path, both) => {
    const at = projects()
    const r = rig({ look_at: { project_defaults: [
      { path: at("shop", "app", "views"), default_models: "configured" },
      { path: at("link", "shop"), default_models: "both_providers" },
    ] } })
    expect(isBoth(await r.look({}, at(...path)))).toBe(both)
    if (both) await Promise.all([r.asked(SOL), r.asked(OPUS)])
  })

  test("a project's row goes before the setting for everywhere, and counts from the next call", async () => {
    const at = projects()
    const r = rig({ look_at: { default_models: "both_providers" } })
    r.live.settings = { ...r.live.settings, look_at: { default_models: "both_providers", project_defaults: [{ path: at("shop"), default_models: "configured" }] } }
    expect(await r.look({}, at("shop"))).toBe("looked alone")
  })

  test.each([[{ provider: "openai" }], [{ models: ["openai"] }]])("a call with %p doesn't ask the setting", async (args) => {
    const at = projects()
    const r = rig({ look_at: { project_defaults: [{ path: at("shop"), default_models: "both_providers" }] } })
    expect(await r.look(args, at("shop"))).toBe("looked alone")
  })
})
