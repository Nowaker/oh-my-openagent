/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { tmpdir } from "node:os"
import type { PluginInput } from "@opencode-ai/plugin"
import { awaitWithinTestBudget } from "../../../../../test-support/test-deadline"
import { BackgroundManager } from "./manager"
import type { BackgroundTask } from "./types"

const OUTCOME_UNKNOWN =
  "The model's route refused this subagent's resubmitted input without proof that it had not run, so the step may already have run. It was not sent again. Relaunch the subagent."
const TOO_LARGE =
  "This resubmitted input was not answered: the model rejected the conversation as too large. Relaunch the subagent on a model with a larger context."
const SLOT = "openai/gpt-6.2-sol"

type Message = { info: Record<string, unknown>; parts: Array<{ type: string; text?: string }> }

function childHistory(started: number, output: "empty" | "partial", error: unknown): Message[] {
  return [
    { info: { id: "msg_1", role: "user", time: { created: started + 10 } }, parts: [{ type: "text", text: "work" }] },
    {
      info: { id: "msg_2", role: "assistant", parentID: "msg_1", error, time: { created: started + 20, completed: started + 30 } },
      parts: output === "partial" ? [{ type: "text", text: "Partial words" }] : [],
    },
  ]
}

function setUp(input: { sessionID: string; status: Record<string, unknown>; storedPause?: unknown; messages: Message[]; resumed: boolean }) {
  const calls: string[] = []
  const session = {
    status: async () => ({ data: { [input.sessionID]: input.status } }),
    get: async () => ({ data: { id: input.sessionID, metadata: input.storedPause ? { pause: input.storedPause } : {} } }),
    messages: async () => ({ data: input.messages }),
    todo: async () => ({ data: [] }),
    prompt: async () => { calls.push("prompt"); return {} },
    promptAsync: async () => { calls.push("promptAsync"); return {} },
    create: async () => { calls.push("create"); return { data: { id: "ses_new" } } },
    abort: async () => { calls.push("abort"); return {} },
  }
  const directory = tmpdir()
  const pluginContext: PluginInput = {
    project: { id: "errored-child", worktree: directory, time: { created: 1 } },
    directory,
    worktree: directory,
    serverUrl: new URL("http://localhost:4096"),
    $: {} as PluginInput["$"],
    client: { session } as unknown as PluginInput["client"],
  }
  const manager = new BackgroundManager({ pluginContext, enableParentSessionNotifications: true })
  const notices: string[] = []
  const noticed = Promise.withResolvers<void>()
  manager["queuePendingParentWake"] = (_parent: string, notification: string) => {
    notices.push(notification)
    noticed.resolve()
  }
  const concurrency = manager["concurrencyManager"]
  expect(concurrency.tryAcquire(SLOT)).toBe(true)
  let releases = 0
  const release = concurrency.release.bind(concurrency)
  concurrency.release = (model: string) => {
    releases++
    release(model)
  }
  const started = Date.now() - 60_000
  const task: BackgroundTask = {
    id: `bg_${input.sessionID}`,
    sessionId: input.sessionID,
    parentSessionId: "ses_parent",
    parentMessageId: "msg_parent",
    description: "errored child",
    prompt: "work",
    agent: "explore",
    status: "running",
    startedAt: new Date(started),
    progress: { toolCalls: 0, lastUpdate: new Date() },
    model: { providerID: "openai", modelID: "gpt-6.2-sol" },
    fallbackChain: [{ providers: ["anthropic"], model: "claude-opus-5-5" }],
    concurrencyKey: SLOT,
    ...(input.resumed && { runOutputSince: started }),
  }
  manager["tasks"].set(task.id, task)
  const firstNotice = () => awaitWithinTestBudget(noticed.promise, "the parent's notice")
  return { manager, task, notices, calls, releases: () => releases, firstNotice }
}

/** Sends session.error then session.idle, and waits until the idle handler has held the child, completed it, or found no output. */
async function errorThenIdle(manager: BackgroundManager, sessionID: string, error: unknown): Promise<void> {
  const settled = Promise.withResolvers<void>()
  const validate = manager["validateSessionHasOutput"].bind(manager)
  manager["validateSessionHasOutput"] = async (...args: Parameters<typeof validate>) => {
    const valid = await validate(...args)
    if (!valid) settled.resolve()
    return valid
  }
  const complete = manager["tryCompleteTask"].bind(manager)
  manager["tryCompleteTask"] = async (...args: Parameters<typeof complete>) => {
    settled.resolve()
    return complete(...args)
  }
  const held = manager["completionHeldForPoll"]?.bind(manager)
  if (held) {
    manager["completionHeldForPoll"] = async (id: string) => {
      const result = await held(id)
      if (result) settled.resolve()
      return result
    }
  }
  manager.handleEvent({ type: "session.error", properties: { sessionID, error } })
  manager.handleEvent({ type: "session.idle", properties: { sessionID } })
  await awaitWithinTestBudget(settled.promise, "the idle handler to hold or complete the child")
}

async function poll(manager: BackgroundManager, times: number): Promise<void> {
  for (let index = 0; index < times; index++) await manager["pollRunningTasks"].call(manager)
}

const cases = [
  ["a first run with no output", false, "empty"],
  ["a first run with output already written", false, "partial"],
  ["a resumed child with no output", true, "empty"],
  ["a resumed child with output already written", true, "partial"],
] as const

describe("a background child whose run ended on an error", () => {
  test.each(cases)("#given an outcome-unknown recovery pause on %s #when it ends #then the parent gets one ERROR with the engine's text and nothing is sent", async (_name, resumed, output) => {
    // given
    const sessionID = `ses_unknown_${resumed}_${output}`
    const error = { name: "UnknownError", data: { message: OUTCOME_UNKNOWN } }
    const pause = { at: Date.now(), state: "paused", mode: "soft", source: { kind: "api", client: "parked-child-recovery" },
      recovery: "outcome-unknown", reason: OUTCOME_UNKNOWN }
    const started = Date.now() - 60_000
    const child = setUp({ sessionID, status: { type: "idle", paused: pause }, storedPause: pause, resumed,
      messages: childHistory(started, output, error) })

    // when
    await errorThenIdle(child.manager, sessionID, error)
    await poll(child.manager, 3)
    await child.firstNotice()
    child.manager.handleEvent({ type: "session.idle", properties: { sessionID } })
    await poll(child.manager, 2)
    const calls = [...child.calls]
    await child.manager.shutdown()

    // then
    expect(child.notices).toHaveLength(1)
    expect(child.notices[0]).toContain("[BACKGROUND TASK ERROR]")
    expect(child.notices[0]).toContain(OUTCOME_UNKNOWN)
    expect(child.notices[0]).not.toContain("[BACKGROUND TASK PAUSED]")
    expect(child.task.status).toBe("error")
    expect(child.task.error).toContain(OUTCOME_UNKNOWN)
    expect(child.releases()).toBe(1)
    expect(calls.filter((call) => call !== "abort")).toEqual([])
  })

  test.each(cases)("#given an error with no pause on %s #when the child stays idle on it #then the parent gets one ERROR with the engine's text and nothing is sent", async (_name, resumed, output) => {
    // given
    const sessionID = `ses_large_${resumed}_${output}`
    const error = { name: "ContextOverflowError", data: { message: TOO_LARGE } }
    const child = setUp({ sessionID, status: { type: "idle" }, resumed, messages: childHistory(Date.now() - 60_000, output, error) })

    // when
    await errorThenIdle(child.manager, sessionID, error)
    await poll(child.manager, 12)
    await child.firstNotice()
    child.manager.handleEvent({ type: "session.idle", properties: { sessionID } })
    await poll(child.manager, 2)
    const calls = [...child.calls]
    await child.manager.shutdown()

    // then
    expect(child.notices).toHaveLength(1)
    expect(child.notices[0]).toContain("[BACKGROUND TASK ERROR]")
    expect(child.notices[0]).toContain(TOO_LARGE)
    expect(child.task.status).toBe("error")
    expect(child.releases()).toBe(1)
    expect(calls.filter((call) => call !== "abort")).toEqual([])
  })

  test("#given a step that errored and was then continued successfully #when the child is idle #then it ends COMPLETED", async () => {
    // given
    const sessionID = "ses_recovered"
    const started = Date.now() - 60_000
    const error = { name: "ContextOverflowError", data: { message: TOO_LARGE } }
    const messages = [
      ...childHistory(started, "partial", error),
      { info: { id: "msg_3", role: "user", time: { created: started + 40 } }, parts: [{ type: "text", text: "go on" }] },
      { info: { id: "msg_4", role: "assistant", parentID: "msg_3", finish: "stop", time: { created: started + 50, completed: started + 60 } },
        parts: [{ type: "text", text: "Done after all" }] },
    ]
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, messages })

    // when
    await poll(child.manager, 1)
    await child.firstNotice()
    await child.manager.shutdown()

    // then
    expect(child.task.status).toBe("completed")
    expect(child.notices).toHaveLength(1)
    expect(child.notices[0]).toContain("[BACKGROUND TASK COMPLETED]")
  })

  test("#given a child whose output ends on an abort #when it is idle #then it still ends COMPLETED as before", async () => {
    // given
    const sessionID = "ses_aborted"
    const error = { name: "MessageAbortedError", data: { message: "The operation was aborted." } }
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, messages: childHistory(Date.now() - 60_000, "partial", error) })

    // when
    await poll(child.manager, 1)
    await child.manager.shutdown()

    // then
    expect(child.task.status).toBe("completed")
  })
})
