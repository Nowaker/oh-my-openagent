/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { tmpdir } from "node:os"
import { noticeField } from "@oh-my-opencode/utils/background-notice"
import type { PluginInput } from "@opencode-ai/plugin"
import { awaitWithinTestBudget } from "../../../../../test-support/test-deadline"
import { BackgroundManager } from "./manager"
import { DEFAULT_STALE_TIMEOUT_MS } from "./constants"
import { hideBackgroundCompactions } from "../../shared/background-compaction"
import { createInternalAgentTextPart } from "../../shared/internal-initiator-marker"
import {
  _resetRuntimeFallbackRecoveryForTesting,
  openRuntimeFallbackRecoveryClaim,
  registerRuntimeFallbackRecoveryOwner,
  settleRuntimeFallbackRecoveryClaim,
} from "../../shared/runtime-fallback-recovery"
import { MIN_SESSION_GONE_POLLS } from "./session-existence"
import { MIN_ERRORED_IDLE_POLLS, OPEN_TODOS_IDLE_POLLS, UNANSWERED_PROMPT_IDLE_POLLS } from "./session-stopped-on-error"
import type { BackgroundTask } from "./types"

const OUTCOME_UNKNOWN =
  "The model's route refused this subagent's resubmitted input without proof that it had not run, so the step may already have run. It was not sent again. Relaunch the subagent."
const TOO_LARGE =
  "This resubmitted input was not answered: the model rejected the conversation as too large. Relaunch the subagent on a model with a larger context."
const UNSENDABLE = "This subagent's resubmitted input can no longer be sent as it was. Relaunch the subagent."
const SLOT = "openai/gpt-6.2-sol"

type Message = { info: Record<string, unknown>; parts: Array<{ type: string; text?: string; ignored?: boolean }> }
const BACKGROUND_MARKER = { type: "compaction", background: { messageID: "msg_1", messageCreatedAt: 1 } }
const BACKGROUND_SUMMARY = { type: "text", text: "Summary", metadata: { opencode: { backgroundCompaction: "cmp_1" } } }
const PARK = {
  at: 1_800_000_000_000,
  state: "paused",
  mode: "soft",
  source: { kind: "api", client: "no_routable_account" },
  reason: "No routable ChatGPT account: every seat is spent",
  error: { model: { providerID: "openai", modelID: "gpt-6.2-sol" } },
}

/** A note OpenCode stored as turnless (noReply), as the engine marks it on the message. */
function noteAfter(started: number, text: string, id = "msg_3", offset = 40): Message {
  return { info: { id, role: "user", noReply: true, time: { created: started + offset } }, parts: [{ type: "text", text }] }
}

/** A user message after the errored step, created 10 ms after it. */
function userAfter(started: number, parts: Message["parts"]): Message {
  return { info: { id: "msg_3", role: "user", time: { created: started + 40 } }, parts }
}

const notices = [
  ["an OpenCode notice", [{ type: "text", text: "Paused by the parent", ignored: true }]],
  ["an OMO no-reply notice", [{ type: "text", text: "A background task finished\n<!-- OMO_INTERNAL_NOREPLY -->" }]],
] as const

function childHistory(started: number, output: "empty" | "partial", error: unknown): Message[] {
  return [
    { info: { id: "msg_1", role: "user", time: { created: started + 10 } }, parts: [{ type: "text", text: "work" }] },
    {
      info: { id: "msg_2", role: "assistant", parentID: "msg_1", error, time: { created: started + 20, completed: started + 30 } },
      parts: output === "partial" ? [{ type: "text", text: "Partial words" }] : [],
    },
  ]
}

function setUp(input: {
  sessionID: string
  status: Record<string, unknown> | (() => Promise<unknown>) | null
  storedPause?: unknown
  messages: Message[]
  resumed: boolean
  todos?: unknown[] | (() => Promise<unknown>)
  /** When the run started; without it, at its first message. A second read of the clock could date it after its own messages. */
  started?: number
}) {
  const calls: string[] = []
  /** The `limit` of each history read, undefined for a read of the whole history. */
  const reads: Array<number | undefined> = []
  const status = input.status
  const session = {
    ...(status !== null && {
      status: typeof status === "function" ? status : async () => ({ data: { [input.sessionID]: status } }),
    }),
    get: async () => ({ data: { id: input.sessionID, metadata: input.storedPause ? { pause: input.storedPause } : {} } }),
    messages: async (request?: { query?: { limit?: number } }) => {
      const limit = request?.query?.limit
      reads.push(limit)
      return { data: limit ? input.messages.slice(-limit) : input.messages }
    },
    todo: async () => (typeof input.todos === "function" ? input.todos() : { data: input.todos ?? [] }),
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
    client: hideBackgroundCompactions({ session }) as unknown as PluginInput["client"],
  }
  const manager = new BackgroundManager({ pluginContext, enableParentSessionNotifications: true })
  const notices: string[] = []
  const noticed = Promise.withResolvers<void>()
  let waiting: { count: number; resolve: () => void } | undefined
  manager["queuePendingParentWake"] = (_parent: string, notification: string) => {
    notices.push(notification)
    noticed.resolve()
    if (waiting && notices.length >= waiting.count) waiting.resolve()
  }
  const concurrency = manager["concurrencyManager"]
  expect(concurrency.tryAcquire(SLOT)).toBe(true)
  let releases = 0
  const release = concurrency.release.bind(concurrency)
  concurrency.release = (model: string) => {
    releases++
    release(model)
  }
  const started = input.started ?? input.messages[0]?.info.time?.created ?? Date.now() - 60_000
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
  const noticeCount = (count: number) => {
    if (notices.length >= count) return Promise.resolve()
    const reached = Promise.withResolvers<void>()
    waiting = { count, resolve: reached.resolve }
    return awaitWithinTestBudget(reached.promise, `notice ${count} to the parent`)
  }
  return { manager, task, notices, calls, reads, releases: () => releases, firstNotice, noticeCount }
}

/** Sends session.error then session.idle, and waits until the idle handler has held the child, completed it, or found no output. */
async function errorThenIdle(manager: BackgroundManager, sessionID: string, error: unknown): Promise<void> {
  await idleAfter(manager, sessionID, [{ type: "session.error", properties: { sessionID, error } }])
}

/** Sends the events then session.idle, and waits until the idle handler has held the child, completed it, or found no output. */
async function idleAfter(manager: BackgroundManager, sessionID: string, events: Array<{ type: string; properties: object }>): Promise<void> {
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
  for (const event of events) manager.handleEvent(event)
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

const NO_ACCOUNT = { name: "APIError", data: { message: "No currently eligible profile in the requested loaner tier", statusCode: 503, isRetryable: true } }

/** A child whose turn has answered (`stop`) or still goes on (`tool-calls`) when the compaction behind it fails. */
function failedSummary(sessionID: string, finish: "stop" | "tool-calls", error: { name: string; data: object } = NO_ACCOUNT, status: Record<string, unknown> = { type: "idle" }) {
  const started = Date.now() - 60_000
  const info = (id: string, role: string, at: number, extra: object = {}) => ({ id, sessionID, role, time: { created: started + at }, ...extra })
  const messages: Message[] = [
    { info: info("msg_1", "user", 10), parts: [{ type: "text", text: "work" }] },
    { info: info("msg_2", "assistant", 20, { parentID: "msg_1", finish, time: { created: started + 20, completed: started + 30 } }),
      parts: finish === "stop" ? [{ type: "text", text: "The whole answer" }] : [{ type: "tool" }] },
    { info: info("msg_3", "user", 40), parts: [{ type: "compaction" }] },
    { info: info("msg_4", "assistant", 50, { parentID: "msg_3", summary: true, error, finish: "error", time: { created: started + 50, completed: started + 60 } }), parts: [] },
  ]
  const child = setUp({ sessionID, status, resumed: false, messages })
  const updated = (row: object) => ({ type: "message.updated", properties: { sessionID, info: row } })
  return {
    ...child, messages,
    begins: updated(info("msg_4", "assistant", 50, { parentID: "msg_3", summary: true })),
    retries: { type: "session.status", properties: { sessionID, status: { type: "retry", attempt: 1, message: "Rate limit exceeded", next: 1 } } },
    fails: { type: "session.error", properties: { sessionID, error } },
    stored: updated(messages[3]!.info),
    nextStep: (extra: object = {}) => updated(info("msg_5", "assistant", 70, { parentID: "msg_1", ...extra })),
    models: () => child.task.attempts?.map(({ providerId }) => providerId) ?? [child.task.model?.providerID],
  }
}

describe("a background child whose compaction summary fails", () => {
  afterEach(_resetRuntimeFallbackRecoveryForTesting)

  const reports = [
    ["session.error", ["begins", "fails"]],
    ["message.updated", ["begins", "stored"]],
    ["message.updated, then session.error", ["begins", "stored", "fails"]],
    ["a retry whose words name a limit", ["begins", "retries"]],
    ["a retry seen after it failed", ["begins", "stored", "retries"]],
    ["all of them, as the engine sends them", ["begins", "retries", "fails", "stored"]],
  ] as const

  test.each(reports)("#given its full answer #when %s reports it #then the answer is its result, and nothing runs twice", async (how, events) => {
    const sessionID = `ses_summary_answered_${how.length}`
    const child = failedSummary(sessionID, "stop")
    await idleAfter(child.manager, sessionID, [child.messages[1]!, ...events].map((event) =>
      typeof event === "string" ? child[event] : { type: "message.updated", properties: { sessionID, info: event.info } }))
    await child.firstNotice()
    await child.manager.shutdown()
    expect(child.calls).not.toContain("create")
    expect(child.models()).toEqual(["openai"])
    expect(child.task.status).toBe("completed")
    expect(child.notices.join()).not.toContain("queued again on a fallback model")
  })

  test.each(reports)("#given a turn that goes on #when %s reports it #then the child stays, and a later failure of its own step moves it", async (_how, events) => {
    const child = failedSummary(`ses_summary_midturn_${_how.length}`, "tool-calls")
    for (const event of events) child.manager.handleEvent(child[event])
    child.manager.handleEvent(child.nextStep())
    await poll(child.manager, 1)
    expect(child.calls).toEqual([])
    expect(child.task).toMatchObject({ status: "running", model: { providerID: "openai" } })

    child.manager.handleEvent(child.nextStep({ error: NO_ACCOUNT }))
    await child.firstNotice()
    await child.manager.shutdown()
    expect(child.notices[0]).toContain("status: queued again on a fallback model")
    expect(child.models()).toEqual(["openai", "anthropic"])
  })

  test("#given a runtime fallback that declines only once the next step runs #then the summary's error still moves nothing", async () => {
    const child = failedSummary("ses_summary_declined_late", "tool-calls")
    registerRuntimeFallbackRecoveryOwner()
    openRuntimeFallbackRecoveryClaim(child.fails, "ses_summary_declined_late")
    child.manager.handleEvent(child.begins)
    child.manager.handleEvent(child.fails)
    child.manager.handleEvent(child.nextStep())
    settleRuntimeFallbackRecoveryClaim(child.fails, "declined")
    await poll(child.manager, 1)
    expect(child.calls).toEqual([])
    expect(child.task).toMatchObject({ status: "running", model: { providerID: "openai" } })
    await child.manager.shutdown()
  })

  test("#given an error that would end a child for good #then the answer before it is still the result", async () => {
    const sessionID = "ses_summary_forbidden"
    const child = failedSummary(sessionID, "stop", { name: "APIError", data: { message: "Selected provider is forbidden" } })
    child.task.fallbackChain = undefined
    await idleAfter(child.manager, sessionID, [child.begins, child.fails, child.stored])
    await child.firstNotice()
    await child.manager.shutdown()
    expect(child.task).toMatchObject({ status: "completed" })
  })

  test("#given a child whose closing summary failed #when its continuation fails alike before its first step is stored #then that moves it", async () => {
    const sessionID = `ses_summary_${crypto.randomUUID()}`
    const child = failedSummary(sessionID, "stop")
    child.manager.handleEvent(child.begins)
    child.manager.handleEvent(child.stored)
    await child.manager["tryCompleteTask"](child.task, "test")
    await child.manager.resume({ sessionId: sessionID, prompt: "go on", parentSessionId: "ses_parent", parentMessageId: "msg_next" })
    child.manager.handleEvent(child.fails)
    await child.noticeCount(2)
    expect(child.notices[1]).toContain("status: queued again on a fallback model")
    expect(child.task.model?.providerID).toBe("anthropic")
    await child.manager.shutdown()
  })

  test("#given a summary OpenCode tries again #when the poll sees that #then the child stays", async () => {
    const child = failedSummary("ses_summary_polled", "stop", NO_ACCOUNT, { type: "retry", attempt: 1, message: "Rate limit exceeded", next: 1 })
    child.manager.handleEvent(child.begins)
    await poll(child.manager, 1)
    expect(child.calls).toEqual([])
    child.manager.handleEvent(child.nextStep())
    await poll(child.manager, 1)
    await child.firstNotice()
    expect(child.notices[0]).toContain("status: queued again on a fallback model")
    await child.manager.shutdown()
  })

  test.each([
    ["words", { ...NO_ACCOUNT, data: { ...NO_ACCOUNT.data, message: "Another account failed" } }],
    ["name", { ...NO_ACCOUNT, name: "AnotherError" }],
  ])("#given a failed summary #when the turn then fails with other %s before its next step is stored #then the child moves", async (what, error) => {
    const sessionID = `ses_summary_then_${what}`
    const child = failedSummary(sessionID, "tool-calls")
    for (const event of [child.begins, child.fails, child.stored]) child.manager.handleEvent(event)
    await poll(child.manager, 1)
    expect(child.calls).toEqual([])
    child.manager.handleEvent({ type: "session.error", properties: { sessionID, error } })
    await child.firstNotice()
    expect(child.notices[0]).toContain("status: queued again on a fallback model")
    expect(child.models()).toEqual(["openai", "anthropic"])
    await child.manager.shutdown()
  })

  test("#given a session that is deleted #then nothing of its summary is kept", async () => {
    const child = failedSummary("ses_summary_deleted", "tool-calls")
    child.manager.handleEvent(child.begins)
    expect(child.manager["openSummaries"].size).toBe(1)
    child.manager.handleEvent({ type: "session.deleted", properties: { info: { id: "ses_summary_deleted" } } })
    expect(child.manager["openSummaries"].size).toBe(0)
    await child.manager.shutdown()
  })

  test("#given a summary that succeeded #when the turn then fails before its next step is stored #then the child moves", async () => {
    const child = failedSummary("ses_summary_succeeded", "tool-calls")
    child.manager.handleEvent(child.begins)
    child.manager.handleEvent({ type: "message.updated", properties: { sessionID: "ses_summary_succeeded",
      info: { ...child.messages[3]!.info, error: undefined, finish: "stop" } } })
    child.manager.handleEvent(child.fails)
    await child.firstNotice()
    await child.manager.shutdown()
    expect(child.models()).toEqual(["openai", "anthropic"])
  })
})

test("#given a runtime fallback #when message.updated brings a child's error first #then the child moves only once that has declined it", async () => {
  const sessionID = "ses_runtime_fallback_first"
  const messages = childHistory(Date.now() - 60_000, "empty", NO_ACCOUNT)
  const child = setUp({ sessionID, status: { type: "idle" }, resumed: false, messages })
  try {
    registerRuntimeFallbackRecoveryOwner()
    const failed = { type: "session.error", properties: { sessionID, error: NO_ACCOUNT } }
    openRuntimeFallbackRecoveryClaim(failed, sessionID)
    child.manager.handleEvent({ type: "message.updated", properties: { sessionID, info: { ...messages[1]?.info, sessionID } } })
    child.manager.handleEvent(failed)
    await poll(child.manager, 1)
    expect(child.calls).toEqual([])

    settleRuntimeFallbackRecoveryClaim(failed, "declined")
    await child.firstNotice()
    expect(child.notices[0]).toContain("status: queued again on a fallback model")
  } finally {
    _resetRuntimeFallbackRecoveryForTesting()
    await child.manager.shutdown()
  }
})

describe("a background child whose run ended on an error", () => {
  test.each(["session.error", "message.updated"])("#given a 503 whose words say nothing about a retry #when %s reports it #then the child goes on with its fallback", async (type) => {
    // given
    const sessionID = `ses_status_${type.replace(".", "_")}`
    const error = { name: "APIError", data: { message: "No currently eligible profile in the requested loaner tier", statusCode: 503, isRetryable: true } }
    const messages = childHistory(Date.now() - 60_000, "empty", error)
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: false, messages })

    // when
    child.manager.handleEvent({ type, properties: { sessionID, error, info: { ...messages[1]?.info, sessionID } } })
    await child.firstNotice()
    await child.manager.shutdown()

    // then
    expect(child.notices[0]).toContain("status: queued again on a fallback model")
    expect(child.task.attempts?.map(({ providerId, modelId }) => `${providerId}/${modelId}`)).toEqual(["openai/gpt-6.2-sol", "anthropic/claude-opus-5-5"])
  })

  test.each(cases)("#given a recovery pause whose input can no longer be sent, on %s #when it ends #then the parent gets one ERROR with the engine's text and the task stops", async (_name, resumed, output) => {
    // given
    const sessionID = `ses_unsendable_${resumed}_${output}`
    const error = { name: "UnknownError", data: { message: UNSENDABLE } }
    const pause = { at: Date.now(), state: "paused", mode: "soft", source: { kind: "api", client: "parked-child-recovery" },
      recovery: "never-dispatched", reason: UNSENDABLE }
    const started = Date.now() - 60_000
    const child = setUp({ sessionID, status: { type: "idle", paused: pause }, storedPause: pause, resumed,
      messages: childHistory(started, output, error) })

    // when
    await errorThenIdle(child.manager, sessionID, error)
    await poll(child.manager, 3)
    await child.firstNotice()
    await poll(child.manager, 2)
    const calls = [...child.calls]
    await child.manager.shutdown()

    // then
    expect(child.notices).toHaveLength(1)
    expect(child.notices[0]).toContain("\nstatus: failed\n")
    expect(child.notices[0]).toContain(UNSENDABLE)
    expect(child.task.status).toBe("error")
    expect(child.task.error).toContain(UNSENDABLE)
    expect(child.releases()).toBe(1)
    expect(calls.filter((call) => call !== "abort")).toEqual([])
  })

  test("#given a final recovery pause that answered two stranded prompts with error replies #when it ends and their events arrive #then the parent gets one ERROR and no run starts", async () => {
    // given
    const sessionID = "ses_stranded_replies"
    const error = { name: "UnknownError", data: { message: UNSENDABLE } }
    const pause = { at: Date.now(), state: "paused", mode: "soft", source: { kind: "api", client: "parked-child-recovery" },
      recovery: "source-changed", reason: UNSENDABLE }
    const started = Date.now() - 60_000
    const reply = (id: string, parentID: string, at: number): Message => ({
      info: { id, role: "assistant", parentID, finish: "error", error, time: { created: started + at, completed: started + at + 1 } },
      parts: [],
    })
    const messages: Message[] = [
      ...childHistory(started, "partial", error),
      { info: { id: "msg_3", role: "user", time: { created: started + 40 } }, parts: [{ type: "text", text: "Also check the tests" }] },
      { info: { id: "msg_4", role: "user", time: { created: started + 50 } }, parts: [{ type: "text", text: "And the docs" }] },
      reply("msg_5", "msg_3", 60),
      reply("msg_6", "msg_4", 70),
    ]
    const child = setUp({ sessionID, status: { type: "idle", paused: pause }, storedPause: pause, resumed: false, messages })

    // when
    await errorThenIdle(child.manager, sessionID, error)
    await poll(child.manager, 3)
    await child.firstNotice()
    for (const message of messages.slice(-2)) {
      child.manager.handleEvent({ type: "message.updated", properties: { sessionID, info: { ...message.info, sessionID } } })
    }
    await poll(child.manager, 2)
    const calls = [...child.calls]
    await child.manager.shutdown()

    // then
    expect(child.notices).toHaveLength(1)
    expect(child.notices[0]).toContain("\nstatus: failed\n")
    expect(child.notices[0]).toContain(UNSENDABLE)
    expect(child.task.status).toBe("error")
    expect(child.releases()).toBe(1)
    expect(calls.filter((call) => call !== "abort")).toEqual([])
  })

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
    expect(child.notices[0]).toContain("\nstatus: failed\n")
    expect(child.notices[0]).toContain(OUTCOME_UNKNOWN)
    expect(child.notices[0]).not.toContain("\nstatus: paused\n")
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
    expect(child.notices[0]).toContain("\nstatus: failed\n")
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
    expect(child.notices[0]).toContain("\nstatus: completed\n")
  })

  test.each([
    { finish: "stop", ends: "completed" },
    { finish: "tool-calls", ends: "running" },
  ])("#given a background compaction stored behind a step that ended on $finish #when the child is idle #then it is $ends, as without one", async ({ finish, ends }) => {
    // given
    const sessionID = `ses_background_pair_${finish}`
    const started = Date.now() - 60_000
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, messages: [
      { info: { id: "msg_1", role: "user", time: { created: started + 10 } }, parts: [{ type: "text", text: "work" }] },
      { info: { id: "msg_2", role: "assistant", parentID: "msg_1", finish, time: { created: started + 20, completed: started + 30 } },
        parts: [{ type: "text", text: "The child's own words" }] },
      { info: { id: "msg_3", role: "user", time: { created: started + 40 } }, parts: [BACKGROUND_MARKER] },
      { info: { id: "msg_4", role: "assistant", parentID: "msg_3", summary: true, finish: "stop", time: { created: started + 40, completed: started + 40 } },
        parts: [BACKGROUND_SUMMARY] },
    ] })

    // when
    await poll(child.manager, 2)
    await child.manager.shutdown()

    // then
    expect(child.task.status).toBe(ends as BackgroundTask["status"])
    expect(child.notices).toHaveLength(ends === "completed" ? 1 : 0)
  })

  test("#given a child that wrote its full answer and whose closing compaction then failed #when it stays idle #then it ends COMPLETED", async () => {
    // given
    const sessionID = "ses_compaction_failed"
    const started = Date.now() - 60_000
    const messages: Message[] = [
      ...childHistory(started, "partial", undefined),
      { info: { id: "msg_3", role: "user", time: { created: started + 40 } }, parts: [{ type: "compaction" }] },
      { info: { id: "msg_4", role: "assistant", parentID: "msg_3", summary: true, error: { name: "UnknownError", data: { message: "summary rejected" } },
        time: { created: started + 50, completed: started + 60 } }, parts: [] },
    ]
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, messages })

    // when
    await poll(child.manager, MIN_ERRORED_IDLE_POLLS + 2)
    await child.firstNotice()
    await child.manager.shutdown()

    // then
    expect(child.task.status).toBe("completed")
    expect(child.notices).toHaveLength(1)
    expect(child.notices[0]).toContain("\nstatus: completed\n")
  })

  test("#given a later step refused as too large and a failed compaction after it #when it stays idle #then it ends ERROR with the refused step's error", async () => {
    // given
    const sessionID = "ses_compaction_after_refusal"
    const started = Date.now() - 60_000
    const error = { name: "ContextOverflowError", data: { message: TOO_LARGE } }
    const messages: Message[] = [
      ...childHistory(started, "partial", error),
      { info: { id: "msg_3", role: "user", time: { created: started + 40 } }, parts: [{ type: "compaction" }] },
      { info: { id: "msg_4", role: "assistant", parentID: "msg_3", summary: true, error: { name: "UnknownError", data: { message: "summary rejected" } },
        time: { created: started + 50, completed: started + 60 } }, parts: [] },
    ]
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, messages })

    // when
    await poll(child.manager, MIN_ERRORED_IDLE_POLLS + 2)
    await child.firstNotice()
    await child.manager.shutdown()

    // then
    expect(child.task.status).toBe("error")
    expect(child.notices).toHaveLength(1)
    expect(child.notices[0]).toContain(TOO_LARGE)
  })

  test("#given an errored turn, then enough notices and a compaction to push the turn out of the newest messages #when it stays idle #then it ends ERROR with that turn's error", async () => {
    // given
    const sessionID = "ses_compaction_in_window"
    const started = Date.now() - 60_000
    const error = { name: "ContextOverflowError", data: { message: TOO_LARGE } }
    const notes: Message[] = Array.from({ length: 25 }, (_, index) => ({
      info: { id: `msg_n${String(index).padStart(2, "0")}`, role: "user", time: { created: started + 40 + index } },
      parts: [{ type: "text", text: "Paused by the parent", ignored: true }],
    }))
    // The newest 20 messages hold the summary, the only assistant message among them, and not the errored turn.
    const messages: Message[] = [
      ...childHistory(started, "partial", error),
      ...notes,
      { info: { id: "msg_3", role: "user", time: { created: started + 100 } }, parts: [{ type: "compaction" }] },
      { info: { id: "msg_4", role: "assistant", parentID: "msg_3", summary: true, finish: "stop",
        time: { created: started + 110, completed: started + 120 } }, parts: [{ type: "text", text: "Summary of the work so far" }] },
    ]
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, messages })

    // when
    await poll(child.manager, MIN_ERRORED_IDLE_POLLS + 2)
    await child.firstNotice()
    await child.manager.shutdown()

    // then
    expect(child.task.status).toBe("error")
    expect(child.notices).toHaveLength(1)
    expect(child.notices[0]).toContain(TOO_LARGE)
  })

  const OUTCOME_UNKNOWN_PAUSE = { at: 1_800_000_000_500, state: "paused", mode: "soft",
    source: { kind: "api", client: "parked-child-recovery" }, recovery: "outcome-unknown", reason: OUTCOME_UNKNOWN }
  const unreadable = {
    "an error response": async () => ({ error: { name: "UnknownError" }, response: { status: 500 } }),
    "a throw": async () => { throw new Error("status read failed") },
  } as const

  test.each(Object.keys(unreadable) as Array<keyof typeof unreadable>)("#given a parked child with output #when the poll's status read fails with %s #then nothing is reported and nothing is aborted", async (form) => {
    // given
    const sessionID = `ses_park_unreadable_${form.length}`
    let reads = 0
    const status = async () => (reads++ === 0 ? { data: { [sessionID]: { type: "idle", paused: PARK } } } : unreadable[form]())
    const child = setUp({ sessionID, status, storedPause: PARK, resumed: true, messages: childHistory(Date.now() - 60_000, "partial", undefined) })
    await poll(child.manager, 1)
    await child.firstNotice()

    // when
    await poll(child.manager, MIN_ERRORED_IDLE_POLLS + 2)
    const calls = [...child.calls]
    await child.manager.shutdown()

    // then
    expect(child.notices).toHaveLength(1)
    expect(child.notices[0]).toContain("\nstatus: paused\n")
    expect(child.task.status).toBe("running")
    expect(calls).toEqual([])
  })

  test.each(Object.keys(unreadable) as Array<keyof typeof unreadable>)("#given an outcome-unknown child with output #when the poll's status read fails with %s #then nothing is reported until the pause can be read, then one ERROR", async (form) => {
    // given
    const sessionID = `ses_unknown_unreadable_${form.length}`
    let readable = false
    const status = async () => (readable ? { data: { [sessionID]: { type: "idle", paused: OUTCOME_UNKNOWN_PAUSE } } } : unreadable[form]())
    const child = setUp({ sessionID, status, storedPause: OUTCOME_UNKNOWN_PAUSE, resumed: true,
      messages: childHistory(Date.now() - 60_000, "partial", undefined) })

    // when
    await poll(child.manager, MIN_ERRORED_IDLE_POLLS + 2)
    const whileUnreadable = { status: child.task.status, notices: child.notices.length, calls: [...child.calls] }
    readable = true
    await poll(child.manager, 1)
    await child.firstNotice()
    await child.manager.shutdown()

    // then
    expect(whileUnreadable).toEqual({ status: "running", notices: 0, calls: [] })
    expect(child.task.status).toBe("error")
    expect(child.notices).toHaveLength(1)
    expect(child.notices[0]).toContain(OUTCOME_UNKNOWN)
  })

  test("#given a child parked for longer than the stale timeout #when its status read fails #then it is neither pruned nor timed out", async () => {
    // given
    const sessionID = "ses_long_park_unreadable"
    let reads = 0
    const status = async () => (reads++ === 0 ? { data: { [sessionID]: { type: "idle", paused: PARK } } } : unreadable["an error response"]())
    const child = setUp({ sessionID, status, storedPause: PARK, resumed: true, messages: childHistory(Date.now() - 60_000, "partial", undefined) })
    await poll(child.manager, 1)
    await child.firstNotice()
    const longAgo = new Date(Date.now() - DEFAULT_STALE_TIMEOUT_MS - 60_000)
    child.task.startedAt = longAgo
    child.task.progress = { toolCalls: 0, lastUpdate: longAgo }

    // when
    await poll(child.manager, 2)
    const calls = [...child.calls]
    await child.manager.shutdown()

    // then
    expect(child.task.status).toBe("running")
    expect(child.notices).toHaveLength(1)
    expect(calls).toEqual([])
  })

  test("#given a parked child this process no longer owns #when its status reads unpaused past the inactivity limit #then it ends and frees its slot", async () => {
    // given
    const sessionID = "ses_unowned_park"
    let paused = true
    const status = async () => ({ data: { [sessionID]: { type: "idle", ...(paused && { paused: PARK }) } } })
    const child = setUp({ sessionID, status, storedPause: PARK, resumed: true, messages: childHistory(Date.now() - 60_000, "partial", undefined) })
    await poll(child.manager, 1)
    await child.firstNotice()
    const longAgo = new Date(Date.now() - DEFAULT_STALE_TIMEOUT_MS - 60_000)
    child.task.startedAt = longAgo
    child.task.progress = { toolCalls: 0, lastUpdate: longAgo }
    child.manager["taskRecovery"].owns = () => false
    paused = false

    // when
    await poll(child.manager, 1)
    const status1 = child.task.status
    const releases = child.releases()
    await child.manager.shutdown()

    // then
    expect(status1).toBe("error")
    expect(releases).toBe(1)
  })

  test("#given a child parked past the inactivity limit #when it is unpaused and finishes before the next poll #then it is COMPLETED, not timed out", async () => {
    // given
    const sessionID = "ses_long_park_unpaused"
    let paused = true
    const status = async () => ({ data: { [sessionID]: { type: "idle", ...(paused && { paused: PARK }) } } })
    const child = setUp({ sessionID, status, storedPause: PARK, resumed: true, messages: childHistory(Date.now() - 60_000, "partial", undefined) })
    await poll(child.manager, 1)
    await child.firstNotice()
    const longAgo = new Date(Date.now() - DEFAULT_STALE_TIMEOUT_MS - 60_000)
    child.task.startedAt = longAgo
    child.task.progress = { toolCalls: 0, lastUpdate: longAgo }
    paused = false

    // when
    await poll(child.manager, 1)
    await child.noticeCount(2)
    await child.manager.shutdown()

    // then it was never seen running, so its result is all the parent hears
    expect(child.task.status).toBe("completed")
    expect(child.notices).toHaveLength(2)
    expect(child.notices[1]).toContain("\nstatus: completed\n")
  })

  test("#given a parked child whose status read has failed for hours #when the poll runs #then it is still not given up", async () => {
    // given
    const sessionID = "ses_park_unreadable_for_good"
    let reads = 0
    const status = async () => (reads++ === 0 ? { data: { [sessionID]: { type: "idle", paused: PARK } } } : unreadable["an error response"]())
    const child = setUp({ sessionID, status, storedPause: PARK, resumed: true, messages: childHistory(Date.now() - 60_000, "partial", undefined) })
    await poll(child.manager, 1)
    await child.firstNotice()
    const longAgo = new Date(Date.now() - DEFAULT_STALE_TIMEOUT_MS - 60_000)
    child.task.startedAt = longAgo
    child.task.progress = { toolCalls: 0, lastUpdate: longAgo }
    await poll(child.manager, 1)

    // when
    await poll(child.manager, 1)
    await child.manager.shutdown()

    // then
    expect(child.task.status).toBe("running")
    expect(child.notices).toHaveLength(1)
  })

  test("#given a child whose messages cannot be read on session.idle #when the idle event fires #then it is left to the poll, which reads the error", async () => {
    // given
    const sessionID = "ses_idle_read_throws"
    const error = { name: "ContextOverflowError", data: { message: TOO_LARGE } }
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, messages: childHistory(Date.now() - 60_000, "partial", error) })
    const session = child.manager["client"].session as { messages: (...args: unknown[]) => Promise<unknown> }
    const read = session.messages
    let failures = 1
    session.messages = async (...args: unknown[]) => {
      if (failures-- > 0) throw new Error("messages read failed")
      return read(...args)
    }

    // when
    await idleAfter(child.manager, sessionID, [])
    const afterIdle = child.task.status
    await poll(child.manager, MIN_ERRORED_IDLE_POLLS + 1)
    await child.firstNotice()
    await child.manager.shutdown()

    // then
    expect(afterIdle).toBe("running")
    expect(child.task.status).toBe("error")
    expect(child.notices).toHaveLength(1)
    expect(child.notices[0]).toContain(TOO_LARGE)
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

  test.each(["partial", "empty"] as const)("#given a person pressed ESC in the middle of a step with %s output #when the child is idle #then it ends at once, cancelled, with a note and no advice to retry", async (output) => {
    // given
    const sessionID = `ses_escaped_${output}`
    const error = { name: "MessageAbortedError", data: { message: "Aborted", cause: "cancel", requester: "tui" } }
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: false, messages: childHistory(Date.now() - 60_000, output, error) })

    // when
    await poll(child.manager, 1)
    await child.firstNotice()
    const status = child.task.status
    await child.manager.shutdown()

    // then
    expect(status).toBe("cancelled")
    expect(child.notices).toHaveLength(1)
    expect(child.notices[0]).toMatch(/^(?:ended_early|answered|open_todos): /m)
    expect(child.notices[0]).not.toContain("decide whether to retry")
    expect(child.notices[0]?.includes("Partial words")).toBe(output === "partial")
  })

  test.each(notices)("#given an errored step with output followed by %s #when the poll looks #then the error still decides", async (_name, parts) => {
    // given
    const sessionID = "ses_notice_poll"
    const started = Date.now() - 60_000
    const error = { name: "ContextOverflowError", data: { message: TOO_LARGE } }
    const messages = [...childHistory(started, "partial", error), userAfter(started, [...parts])]
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, messages })

    // when
    await poll(child.manager, 12)
    await child.firstNotice()
    await poll(child.manager, 2)
    const calls = [...child.calls]
    await child.manager.shutdown()

    // then
    expect(child.notices).toHaveLength(1)
    expect(child.notices[0]).toContain("\nstatus: failed\n")
    expect(child.notices[0]).toContain(TOO_LARGE)
    expect(child.task.status).toBe("error")
    expect(calls.filter((call) => call !== "abort")).toEqual([])
  })

  test.each(notices)("#given events showed an errored step with output, then %s #when session.idle fires #then the child is left to the poll, which ends it as ERROR", async (_name, parts) => {
    // given
    const sessionID = "ses_notice_idle"
    const started = Date.now() - 60_000
    const error = { name: "ContextOverflowError", data: { message: TOO_LARGE } }
    const history = childHistory(started, "partial", error)
    const notice = userAfter(started, [...parts])
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: false, messages: [...history, notice] })
    child.manager["observedOutputSessions"].add(sessionID)

    // when
    await idleAfter(child.manager, sessionID, [
      { type: "message.updated", properties: { sessionID, info: { ...history[1]?.info, sessionID } } },
      { type: "message.updated", properties: { sessionID, info: { ...notice.info, sessionID } } },
    ])
    const afterIdle = child.task.status
    await poll(child.manager, 12)
    await child.firstNotice()
    await child.manager.shutdown()

    // then
    expect(afterIdle).toBe("running")
    expect(child.notices).toHaveLength(1)
    expect(child.notices[0]).toContain("\nstatus: failed\n")
    expect(child.task.status).toBe("error")
  })

  test("#given a finished child with a turnless note after its last turn #when the poll looks #then it ends COMPLETED at once, once", async () => {
    // given
    const sessionID = "ses_note_completed"
    const started = Date.now() - 60_000
    const messages = [...childHistory(started, "partial", undefined), noteAfter(started, "FYI from the coordinator")]
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, messages })

    // when
    await idleAfter(child.manager, sessionID, [])
    await poll(child.manager, 1)
    await child.firstNotice()
    await poll(child.manager, 2)
    const calls = [...child.calls]
    await child.manager.shutdown()

    // then
    expect(child.task.status).toBe("completed")
    expect(child.notices).toHaveLength(1)
    expect(child.notices[0]).toContain("\nstatus: completed\n")
    expect(calls.filter((call) => call !== "abort")).toEqual([])
  })

  test("#given an errored child with a turnless note after its last turn #when it stays idle #then it ends ERROR after the error wait, once", async () => {
    // given
    const sessionID = "ses_note_error"
    const started = Date.now() - 60_000
    const error = { name: "ContextOverflowError", data: { message: TOO_LARGE } }
    const messages = [...childHistory(started, "partial", error), noteAfter(started, "FYI from the coordinator")]
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, messages })

    // when
    await poll(child.manager, MIN_ERRORED_IDLE_POLLS - 1)
    const beforeBound = child.task.status
    await poll(child.manager, 1)
    await child.firstNotice()
    await poll(child.manager, 2)
    await child.manager.shutdown()

    // then
    expect(beforeBound).toBe("running")
    expect(child.task.status).toBe("error")
    expect(child.notices).toHaveLength(1)
    expect(child.notices[0]).toContain(TOO_LARGE)
  })

  test("#given a finished child with a real prompt after its last turn that nothing starts #when it stays idle #then it runs for the prompt wait, then its last turn decides once", async () => {
    // given
    const sessionID = "ses_real_prompt"
    const started = Date.now() - 60_000
    const messages = [...childHistory(started, "partial", undefined), userAfter(started, [{ type: "text", text: "One more thing" }])]
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, messages })

    // when
    await poll(child.manager, UNANSWERED_PROMPT_IDLE_POLLS - 1)
    const beforeBound = { status: child.task.status, notices: child.notices.length }
    await poll(child.manager, 1)
    await child.firstNotice()
    await poll(child.manager, 2)
    const calls = [...child.calls]
    await child.manager.shutdown()

    // then
    expect(beforeBound).toEqual({ status: "running", notices: 0 })
    expect(child.task.status).toBe("completed")
    expect(child.notices).toHaveLength(1)
    expect(calls.filter((call) => call !== "abort")).toEqual([])
  })

  test("#given a waiting prompt #when another prompt is stored #then the prompt wait starts over", async () => {
    // given
    const sessionID = "ses_prompt_restart"
    const started = Date.now() - 60_000
    const messages: Message[] = [...childHistory(started, "partial", undefined), userAfter(started, [{ type: "text", text: "First" }])]
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, messages })
    await poll(child.manager, UNANSWERED_PROMPT_IDLE_POLLS - 10)

    // when
    messages.push({ info: { id: "msg_4", role: "user", time: { created: started + 45 } }, parts: [{ type: "text", text: "Second" }] })
    await poll(child.manager, 20)
    await child.manager.shutdown()

    // then
    expect(child.task.status).toBe("running")
    expect(child.notices).toEqual([])
  })

  test("#given an errored child that waited 9 polls #when a retry prompt is stored #then it is not ended on the next poll", async () => {
    // given
    const sessionID = "ses_retry_after_nine"
    const started = Date.now() - 60_000
    const error = { name: "ContextOverflowError", data: { message: TOO_LARGE } }
    const messages: Message[] = [...childHistory(started, "partial", error)]
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, messages })
    await poll(child.manager, MIN_ERRORED_IDLE_POLLS - 1)

    // when
    messages.push(userAfter(started, [{ type: "text", text: "Retry, smaller" }]))
    await poll(child.manager, MIN_ERRORED_IDLE_POLLS + 2)
    await child.manager.shutdown()

    // then
    expect(child.task.status).toBe("running")
    expect(child.notices).toEqual([])
  })

  test("#given a resumed child whose earlier run errored and whose resume prompt is not stored yet #when it stays idle #then the earlier error does not end it", async () => {
    // given
    const sessionID = "ses_resume_not_stored"
    const started = Date.now() - 60_000
    const error = { name: "ContextOverflowError", data: { message: TOO_LARGE } }
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, started, messages: childHistory(started - 1_000, "partial", error) })

    // when
    await poll(child.manager, MIN_ERRORED_IDLE_POLLS + 2)
    await child.manager.shutdown()

    // then
    expect(child.task.status).toBe("running")
    expect(child.notices).toEqual([])
  })

  test("#given a child that errored before writing output, then got a turnless note #when it stays idle past the error wait #then it ends ERROR with the error, once", async () => {
    // given
    const sessionID = "ses_no_output_note"
    const started = Date.now() - 60_000
    const error = { name: "ContextOverflowError", data: { message: TOO_LARGE } }
    const messages = [...childHistory(started, "empty", error), noteAfter(started, "Any news?")]
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: false, messages })

    // when
    await poll(child.manager, MIN_ERRORED_IDLE_POLLS - 1)
    const beforeBound = child.task.status
    await poll(child.manager, 1)
    await child.firstNotice()
    await poll(child.manager, 2)
    await child.manager.shutdown()

    // then
    expect(beforeBound).toBe("running")
    expect(child.task.status).toBe("error")
    expect(child.notices).toHaveLength(1)
    expect(child.notices[0]).toContain(TOO_LARGE)
  })

  /** Wraps confirmDirectChildTurn so a test can wait until the nth answer has been taken up as its own run. */
  function trackConfirmations(manager: BackgroundManager): (count?: number) => Promise<void> {
    const confirm = manager["confirmDirectChildTurn"].bind(manager)
    let confirmations = 0
    const waiters: Array<{ count: number; resolve: () => void }> = []
    manager["confirmDirectChildTurn"] = async (...args: Parameters<typeof confirm>) => {
      await confirm(...args)
      confirmations++
      for (const waiter of waiters) if (confirmations >= waiter.count) waiter.resolve()
    }
    return (count = 1) => {
      if (confirmations >= count) return Promise.resolve()
      const reached = Promise.withResolvers<void>()
      waiters.push({ count, resolve: reached.resolve })
      return awaitWithinTestBudget(reached.promise, `answer ${count} to be taken up as its own run`)
    }
  }

  /** Stores a message and sends its message.updated event, as OpenCode does. */
  function store(manager: BackgroundManager, messages: Message[], sessionID: string, message: Message): void {
    messages.push(message)
    manager.handleEvent({ type: "message.updated", properties: { sessionID, info: { ...message.info, sessionID } } })
  }

  test("#given a child the prompt wait ended #when that prompt is answered later #then the answer is its own run, reported once", async () => {
    // given
    const sessionID = "ses_late_answer"
    const started = Date.now() - 60_000
    const messages: Message[] = [...childHistory(started, "partial", undefined), userAfter(started, [{ type: "text", text: "One more thing" }])]
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, messages })
    await poll(child.manager, UNANSWERED_PROMPT_IDLE_POLLS)
    await child.firstNotice()
    const firstRun = child.task.runId
    const confirmed = trackConfirmations(child.manager)

    // when
    const answer = { id: "msg_4", role: "assistant", parentID: "msg_3", finish: "stop", time: { created: Date.now(), completed: Date.now() + 1 } }
    messages.push({ info: answer, parts: [{ type: "text", text: "Done with the one more thing" }] })
    child.manager.handleEvent({ type: "message.updated", properties: { sessionID, info: { ...answer, sessionID } } })
    await confirmed()
    await poll(child.manager, 1)
    await child.noticeCount(2)
    await poll(child.manager, 2)
    const calls = [...child.calls]
    await child.manager.shutdown()

    // then
    expect(child.task.runId).not.toBe(firstRun)
    expect(child.task.status).toBe("completed")
    expect(child.notices).toHaveLength(2)
    expect(child.notices[1]).toContain("\nstatus: completed\n")
    expect(calls.filter((call) => call !== "abort")).toEqual([])
  })

  test("#given a child that already had a direct turn #when that run ends on the prompt wait and the prompt is answered #then the answer is a third run, reported once", async () => {
    // given
    const sessionID = "ses_late_answer_after_direct_turn"
    const started = Date.now() - 60_000
    const messages: Message[] = [...childHistory(started, "partial", undefined)]
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, messages })
    await poll(child.manager, 1)
    await child.firstNotice()
    const confirmed = trackConfirmations(child.manager)
    const now = Date.now() + 1_000
    store(child.manager, messages, sessionID, { info: { id: "msg_5", role: "user", time: { created: now } }, parts: [{ type: "text", text: "Direct follow-up" }] })
    const followUpAnswer = { id: "msg_6", role: "assistant", parentID: "msg_5", finish: "stop", time: { created: now + 10, completed: now + 20 } }
    messages.push(
      { info: followUpAnswer, parts: [{ type: "text", text: "Follow-up done" }] },
      { info: { id: "msg_7", role: "user", time: { created: now + 30 } }, parts: [{ type: "text", text: "And one more" }] },
    )
    child.manager.handleEvent({ type: "message.updated", properties: { sessionID, info: { ...followUpAnswer, sessionID } } })
    await confirmed(1)
    const secondRun = child.task.runId
    await poll(child.manager, UNANSWERED_PROMPT_IDLE_POLLS)
    await child.noticeCount(2)

    // when
    store(child.manager, messages, sessionID, { info: { id: "msg_8", role: "assistant", parentID: "msg_7", finish: "stop",
      time: { created: now + 40, completed: now + 50 } }, parts: [{ type: "text", text: "The one more, done" }] })
    await confirmed(2)
    await poll(child.manager, 1)
    await child.noticeCount(3)
    await poll(child.manager, 2)
    const calls = [...child.calls]
    await child.manager.shutdown()

    // then
    expect(child.task.runId).not.toBe(secondRun)
    expect(child.task.status).toBe("completed")
    expect(child.notices).toHaveLength(3)
    expect(child.notices[2]).toContain("\nstatus: completed\n")
    expect(calls.filter((call) => call !== "abort")).toEqual([])
  })

  test("#given an errored child the prompt wait ended as ERROR #when that prompt is answered later #then the answer is its own run, reported once", async () => {
    // given
    const sessionID = "ses_late_answer_after_error"
    const started = Date.now() - 60_000
    const error = { name: "ContextOverflowError", data: { message: TOO_LARGE } }
    const messages: Message[] = [...childHistory(started, "partial", error), userAfter(started, [{ type: "text", text: "Retry, smaller" }])]
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, messages })
    await poll(child.manager, UNANSWERED_PROMPT_IDLE_POLLS)
    await child.firstNotice()
    const firstNotice = child.notices[0]
    const confirmed = trackConfirmations(child.manager)

    // when
    const now = Date.now() + 1_000
    store(child.manager, messages, sessionID, { info: { id: "msg_4", role: "assistant", parentID: "msg_3", finish: "stop",
      time: { created: now, completed: now + 1 } }, parts: [{ type: "text", text: "Smaller, done" }] })
    await confirmed()
    await poll(child.manager, 1)
    await child.noticeCount(2)
    await poll(child.manager, 2)
    const calls = [...child.calls]
    await child.manager.shutdown()

    // then
    expect(firstNotice).toContain("\nstatus: failed\n")
    expect(child.task.status).toBe("completed")
    expect(child.notices).toHaveLength(2)
    expect(child.notices[1]).toContain("\nstatus: completed\n")
    expect(calls.filter((call) => call !== "abort")).toEqual([])
  })

  test("#given a child that ended ERROR after the error wait #when a direct prompt's new run errors before any busy poll #then it still gets the full error wait", async () => {
    // given
    const sessionID = "ses_new_run_error_wait"
    const started = Date.now() - 60_000
    const error = { name: "ContextOverflowError", data: { message: TOO_LARGE } }
    const messages: Message[] = [...childHistory(started, "partial", error)]
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, messages })
    await poll(child.manager, MIN_ERRORED_IDLE_POLLS)
    await child.firstNotice()
    const confirmed = trackConfirmations(child.manager)
    const now = Date.now() + 1_000
    store(child.manager, messages, sessionID, { info: { id: "msg_5", role: "user", time: { created: now } }, parts: [{ type: "text", text: "Try again" }] })
    store(child.manager, messages, sessionID, { info: { id: "msg_6", role: "assistant", parentID: "msg_5", error,
      time: { created: now + 10, completed: now + 20 } }, parts: [{ type: "text", text: "Partial again" }] })
    await confirmed()

    // when
    await poll(child.manager, MIN_ERRORED_IDLE_POLLS - 1)
    const beforeWait = { status: child.task.status, notices: child.notices.length }
    await poll(child.manager, 1)
    await child.noticeCount(2)
    await child.manager.shutdown()

    // then
    expect(beforeWait).toEqual({ status: "running", notices: 1 })
    expect(child.task.status).toBe("error")
    expect(child.notices).toHaveLength(2)
    expect(child.notices[1]).toContain("\nstatus: failed\n")
  })

  test("#given OMO's own retry prompt that the wait ended on #when it is answered later #then the answer is its own run and the task keeps its prompt", async () => {
    // given
    const sessionID = "ses_late_internal_prompt"
    const started = Date.now() - 60_000
    const messages: Message[] = [...childHistory(started, "partial", undefined), userAfter(started, [createInternalAgentTextPart("continue")])]
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, messages })
    const prompt = child.task.prompt
    await poll(child.manager, UNANSWERED_PROMPT_IDLE_POLLS)
    await child.firstNotice()
    const confirmed = trackConfirmations(child.manager)

    // when
    const now = Date.now() + 1_000
    store(child.manager, messages, sessionID, { info: { id: "msg_4", role: "assistant", parentID: "msg_3", finish: "stop",
      time: { created: now, completed: now + 1 } }, parts: [{ type: "text", text: "Continued, done" }] })
    await confirmed()
    await poll(child.manager, 1)
    await child.noticeCount(2)
    await child.manager.shutdown()

    // then
    expect(child.task.status).toBe("completed")
    expect(child.task.prompt).toBe(prompt)
    expect(child.notices).toHaveLength(2)
  })

  test("#given two waiting prompts the wait ended on #when each is answered later #then each answer is its own run, reported once, and only the last run aborts", async () => {
    // given
    const sessionID = "ses_two_late_answers"
    const started = Date.now() - 60_000
    const messages: Message[] = [
      ...childHistory(started, "partial", undefined),
      userAfter(started, [{ type: "text", text: "First extra" }]),
      { info: { id: "msg_4", role: "user", time: { created: started + 50 } }, parts: [{ type: "text", text: "Second extra" }] },
    ]
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, messages })
    await poll(child.manager, UNANSWERED_PROMPT_IDLE_POLLS)
    await child.firstNotice()
    const confirmed = trackConfirmations(child.manager)
    const answer = (id: string, parentID: string, text: string): Message => {
      const now = Date.now()
      return { info: { id, role: "assistant", parentID, finish: "stop", time: { created: now, completed: now + 1 } }, parts: [{ type: "text", text }] }
    }

    // when
    const first = answer("msg_5", "msg_3", "First extra done")
    store(child.manager, messages, sessionID, first)
    await confirmed(1)
    await poll(child.manager, 1)
    await child.noticeCount(2)
    const callsWhileSecondWaits = [...child.calls]
    store(child.manager, messages, sessionID, answer("msg_6", "msg_4", "Second extra done"))
    await confirmed(2)
    await poll(child.manager, 1)
    await child.noticeCount(3)
    child.manager.handleEvent({ type: "message.updated", properties: { sessionID, info: { ...first.info, sessionID } } })
    await poll(child.manager, 2)
    await child.manager.shutdown()

    // then
    expect(child.task.status).toBe("completed")
    expect(child.notices).toHaveLength(3)
    expect(callsWhileSecondWaits).toEqual([])
    expect(child.calls).toEqual(["abort"])
  })

  test("#given two waiting prompts the wait ended on #when the first answer's run ends on session.idle #then nothing is aborted while the second waits", async () => {
    // given
    const sessionID = "ses_two_late_answers_idle"
    const started = Date.now() - 60_000
    const messages: Message[] = [
      ...childHistory(started, "partial", undefined),
      userAfter(started, [{ type: "text", text: "First extra" }]),
      { info: { id: "msg_4", role: "user", time: { created: started + 50 } }, parts: [{ type: "text", text: "Second extra" }] },
    ]
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, messages })
    await poll(child.manager, UNANSWERED_PROMPT_IDLE_POLLS)
    await child.firstNotice()
    const confirmed = trackConfirmations(child.manager)
    const now = Date.now()

    // when
    store(child.manager, messages, sessionID, { info: { id: "msg_5", role: "assistant", parentID: "msg_3", finish: "stop",
      time: { created: now, completed: now + 1 } }, parts: [{ type: "text", text: "First extra done" }] })
    await confirmed(1)
    await idleAfter(child.manager, sessionID, [])
    await child.noticeCount(2)
    await child.manager.shutdown()

    // then
    expect(child.task.status).toBe("completed")
    expect(child.calls).toEqual([])
  })

  test("#given a prompt whose row is rewritten while its answer is confirmed #when its answer is reported again later #then it is reported once", async () => {
    // given
    const sessionID = "ses_prompt_row_rewritten"
    const started = Date.now() - 60_000
    const messages: Message[] = [...childHistory(started, "partial", undefined)]
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, messages })
    await poll(child.manager, 1)
    await child.firstNotice()
    const confirmed = trackConfirmations(child.manager)
    const now = Date.now() + 1_000
    const prompt: Message = { info: { id: "msg_5", role: "user", time: { created: now } }, parts: [{ type: "text", text: "Direct follow-up" }] }
    const answer: Message = { info: { id: "msg_6", role: "assistant", parentID: "msg_5", finish: "stop", time: { created: now + 10, completed: now + 20 } },
      parts: [{ type: "text", text: "Follow-up done" }] }
    const begin = child.manager["beginDurableRun"].bind(child.manager)
    child.manager["beginDurableRun"] = async (...args: Parameters<typeof begin>) => {
      child.manager.handleEvent({ type: "message.updated", properties: { sessionID, info: { ...prompt.info, sessionID } } })
      return begin(...args)
    }

    // when
    store(child.manager, messages, sessionID, prompt)
    store(child.manager, messages, sessionID, answer)
    await confirmed(1)
    await poll(child.manager, 1)
    await child.noticeCount(2)
    child.manager.handleEvent({ type: "message.updated", properties: { sessionID, info: { ...answer.info, sessionID } } })
    await poll(child.manager, 2)
    await child.manager.shutdown()

    // then
    expect(child.task.status).toBe("completed")
    expect(child.notices).toHaveLength(2)
  })

  describe("steps reported by message.updated, with output already seen", () => {
    const user = (started: number): Message => ({ info: { id: "msg_1", role: "user", time: { created: started + 10 } }, parts: [{ type: "text", text: "work" }] })
    const toolStep = (started: number): Message => ({
      info: { id: "msg_2", role: "assistant", parentID: "msg_1", finish: "tool-calls", time: { created: started + 20, completed: started + 30 } },
      parts: [{ type: "text", text: "Partial words" }, { type: "tool", tool: "bash", state: { status: "completed", input: {}, output: "ok" } }],
    })
    const runningStep = (started: number): Message => ({ info: { id: "msg_3", role: "assistant", parentID: "msg_1", time: { created: started + 40 } }, parts: [] })
    const updated = (sessionID: string, message: Message) => ({ type: "message.updated", properties: { sessionID, info: { ...message.info, sessionID } } })
    const output = (sessionID: string) => ({ type: "message.part.updated", properties: { sessionID, type: "text" } })

    test.each([
      ["a tool-calls step", false],
      ["a tool-calls step and then a new step that is still running", true],
    ] as const)("#given %s #when session.idle arrives #then the child is held for the poll, decided from the events alone", async (_name, withRunningStep) => {
      // given
      const sessionID = `ses_event_steps_${withRunningStep}`
      const started = Date.now() - 60_000
      const messages = [user(started), toolStep(started), ...(withRunningStep ? [runningStep(started)] : [])]
      const child = setUp({ sessionID, status: { type: "idle" }, resumed: false, messages })

      // when
      await idleAfter(child.manager, sessionID, [output(sessionID), ...messages.slice(1).map((message) => updated(sessionID, message))])
      const reads = child.reads.length
      const held = { status: child.task.status, calls: [...child.calls] }
      await child.manager.shutdown()

      // then
      expect(reads).toBe(0)
      expect(held).toEqual({ status: "running", calls: [] })
      expect(child.notices).toEqual([])
    })

    test.each([
      ["two prompts answered in one busy stretch", "msg_3", true],
      ["one prompt answered after a tool step", "msg_1", false],
    ])("#given %s #when the child completes #then only a result that leaves an answer out is marked", async (_name, lastPrompt, marked) => {
      // given
      const sessionID = `ses_answers_${lastPrompt}`
      const started = Date.now() - 60_000
      const first: Message = marked
        ? { info: { id: "msg_2", role: "assistant", parentID: "msg_1", finish: "stop", time: { created: started + 20, completed: started + 30 } },
            parts: [{ type: "text", text: "The first answer" }] }
        : toolStep(started)
      const second: Message = { info: { id: "msg_3", role: "user", time: { created: started + 35 } }, parts: [{ type: "text", text: "Also the docs" }] }
      const last: Message = {
        info: { id: "msg_4", role: "assistant", parentID: lastPrompt, finish: "stop", time: { created: started + 40, completed: started + 50 } },
        parts: [{ type: "text", text: "The last answer" }],
      }
      const messages = [user(started), first, ...(marked ? [second] : []), last]
      const child = setUp({ sessionID, status: { type: "idle" }, resumed: false, messages })

      // when
      for (const message of [...messages, last]) child.manager.handleEvent(updated(sessionID, message))
      await poll(child.manager, 1)
      await child.firstNotice()
      await child.manager.shutdown()

      // then
      expect(child.task.status).toBe("completed")
      expect(child.notices[0]).toContain("The last answer")
      expect(/^answered: 2 prompts\b/m.test(child.notices[0] ?? "")).toBe(marked)
    })

    test("#given a prompt stored while an earlier turn runs on #when that turn's answer arrives, then session.idle and a poll #then the child is held for the prompt", async () => {
      // given
      const sessionID = "ses_event_prompt_held_for_turn_end"
      const started = Date.now() - 60_000
      const held: Message = { info: { id: "msg_2", role: "user", time: { created: started + 15 } }, parts: [{ type: "text", text: "Also the docs" }] }
      const answer: Message = {
        info: { id: "msg_3", role: "assistant", parentID: "msg_1", finish: "stop", time: { created: started + 20, completed: started + 30 } },
        parts: [{ type: "text", text: "The first answer" }],
      }
      const messages = [user(started), held, answer]
      const child = setUp({ sessionID, status: { type: "idle" }, resumed: false, messages })

      // when
      await idleAfter(child.manager, sessionID, [output(sessionID), ...messages.map((message) => updated(sessionID, message))])
      const afterIdle = child.task.status
      await poll(child.manager, 1)
      const afterPoll = { status: child.task.status, calls: [...child.calls] }
      messages.push({
        info: { id: "msg_4", role: "assistant", parentID: "msg_2", finish: "stop", time: { created: started + 40, completed: started + 50 } },
        parts: [{ type: "text", text: "The docs are fine" }],
      })
      await poll(child.manager, 1)
      const afterSecondAnswer = child.task.status
      await child.manager.shutdown()

      // then
      expect(afterIdle).toBe("running")
      expect(afterPoll).toEqual({ status: "running", calls: [] })
      expect(afterSecondAnswer).toBe("completed")
    })

    test.each([
      ["reject", "session.idle"],
      ["reject", "the poll"],
      ["cancel", "session.idle"],
      ["cancel", "the poll"],
    ] as const)("#given a person ended the turn at a tool-calls step (%s) #when %s sees it #then the child ends at once, and its notice says the turn ended early", async (ended, route) => {
      // given
      const sessionID = `ses_ended_${ended}_${route.replace(/\W/g, "_")}`
      const started = Date.now() - 60_000
      const step = toolStep(started)
      const messages = [user(started), { ...step, info: { ...step.info, ended } }]
      const child = setUp({ sessionID, status: { type: "idle" }, resumed: false, messages })

      // when
      if (route === "session.idle") {
        await idleAfter(child.manager, sessionID, [output(sessionID), updated(sessionID, step), updated(sessionID, messages[1]!)])
      } else await poll(child.manager, 1)
      await child.firstNotice()
      const shown = ended === "cancel" ? "cancelled" : "completed"
      const status = child.task.status
      await child.manager.shutdown()

      // then
      expect(status).toBe(shown)
      expect(child.notices).toHaveLength(1)
      expect(noticeField(child.notices[0]!, "status")).toBe(shown)
      expect(child.notices[0]).toContain("Partial words")
      expect(child.notices[0]).toMatch(/^(?:ended_early|answered|open_todos): /m)
    })

    test.each([
      ["a turn a person ended", { ended: "cancel" }, "over"],
      ["an answered turn", { finish: "stop" }, "running"],
    ] as const)("#given open todos after %s #when the child is polled #then it is %s", async (_name, step, status) => {
      // given
      const sessionID = `ses_open_todos_${status}`
      const [prompt, last] = childHistory(Date.now() - 60_000, "partial", undefined)
      const messages = [prompt!, { ...last!, info: { ...last!.info, finish: "tool-calls", ...step } }]
      const todos = [{ id: "1", content: "Check the docs", status: "pending", priority: "high" }]
      const child = setUp({ sessionID, status: { type: "idle" }, resumed: false, messages, todos })

      // when
      await poll(child.manager, 1)
      const polled = child.task.status === "running" ? "running" : "over"
      await child.manager.shutdown()

      // then
      expect(polled).toBe(status)
    })

    describe("#given an answered turn with an open todo that no reminder takes up", () => {
      const OPEN = { id: "2", content: "Check the docs", status: "pending", priority: "high" }
      const answeredWithOpenTodo = (sessionID: string, readTodos?: () => Promise<unknown>) => {
        const started = Date.now() - 60_000
        const status: Record<string, unknown> = { type: "idle" }
        const [prompt, last] = childHistory(started, "partial", undefined)
        const messages = [prompt!, { ...last!, info: { ...last!.info, finish: "stop" } }]
        const child = setUp({
          sessionID, status, resumed: false, messages,
          todos: readTodos ?? [{ id: "1", content: "Measure", status: "completed", priority: "high" }, OPEN],
        })
        const later = (id: string, role: string, text: string, info: object = {}): Message => ({
          info: { id, role, time: { created: started + 40, completed: started + 50 }, ...info }, parts: [{ type: "text", text }],
        })
        return { ...child, status, messages, later }
      }

      test("#when the wait is over #then the task completes once as of that answer, names the todo, and leaves the child alone", async () => {
        const child = answeredWithOpenTodo("ses_todo_left")
        await poll(child.manager, OPEN_TODOS_IDLE_POLLS - 1)
        expect(child.task.status).toBe("running")
        await poll(child.manager, 1)
        // Written after the child was looked at last, so it is not part of what is reported.
        child.messages.push(child.later("msg_9", "assistant", "Something newer", { finish: "stop" }))
        await child.firstNotice()
        await child.manager.shutdown()
        expect(child.task.status).toBe("completed")
        expect(child.releases()).toBe(1)
        expect(child.calls).toEqual([])
        expect(child.notices).toHaveLength(1)
        expect(child.notices[0]).toContain("Partial words")
        expect(child.notices[0]).not.toContain("Something newer")
        expect(noticeField(child.notices[0] ?? "", "open_todos")).toContain('"Check the docs"')
        expect(child.notices[0]).not.toContain('"Measure"')
      })

      test("#when the child is prompted right after that answer was settled on #then its new answer is a run of its own", async () => {
        const sessionID = "ses_todo_prompted_after"
        const child = answeredWithOpenTodo(sessionID)
        await poll(child.manager, OPEN_TODOS_IDLE_POLLS)
        await child.firstNotice()
        // Created before the task was completed, but after the answer it was completed on.
        const prompt = child.later("msg_3", "user", "Now check the docs")
        const answer = child.later("msg_4", "assistant", "The docs are fine", { parentID: "msg_3", finish: "stop" })
        child.messages.push(prompt, answer)
        const confirm = child.manager["confirmDirectChildTurn"].bind(child.manager)
        let confirmed: Promise<void> = Promise.resolve()
        child.manager["confirmDirectChildTurn"] = (...args) => (confirmed = confirm(...args))
        for (const message of [prompt, answer]) child.manager.handleEvent(updated(sessionID, message))
        await awaitWithinTestBudget(confirmed, "the new run")
        const status = child.task.status
        await child.manager.shutdown()
        expect(status).toBe("running")
        expect(child.task.openTodosNote).toBeUndefined()
      })

      test.each([
        ["a prompt is stored", (child: ReturnType<typeof answeredWithOpenTodo>) => { child.messages.push(child.later("msg_3", "user", "One more thing")) }],
        ["the child turns busy", (child: ReturnType<typeof answeredWithOpenTodo>) => { child.status.type = "busy" }],
        ["the child is paused", (child: ReturnType<typeof answeredWithOpenTodo>) => { child.status.paused = PARK }],
        ["a goal is set", (child: ReturnType<typeof answeredWithOpenTodo>) => { Reflect.set(child.manager, "hasActiveGoal", () => true) }],
      ] as const)("#when %s during the last poll's todo read #then the task goes on and the child is not aborted", async (_name, change) => {
        let reads = 0
        const child: ReturnType<typeof answeredWithOpenTodo> = answeredWithOpenTodo("ses_todo_race", async () => {
          if (++reads === OPEN_TODOS_IDLE_POLLS) change(child)
          return { data: [OPEN] }
        })
        await poll(child.manager, OPEN_TODOS_IDLE_POLLS)
        const seen = { reads, status: child.task.status, calls: [...child.calls], notices: child.notices.length }
        await child.manager.shutdown()
        expect(seen).toEqual({ reads: OPEN_TODOS_IDLE_POLLS, status: "running", calls: [], notices: 0 })
      })

      test.each([
        ["the child works", (child: ReturnType<typeof answeredWithOpenTodo>) => { child.status.type = "busy"; return () => { child.status.type = "idle" } }],
        ["a subagent of its own runs", (child: ReturnType<typeof answeredWithOpenTodo>) => {
          Reflect.set(child.manager, "hasActiveChildTasks", () => true)
          return () => { Reflect.deleteProperty(child.manager, "hasActiveChildTasks") }
        }],
        ["its history cannot be read", (child: ReturnType<typeof answeredWithOpenTodo>) => {
          Reflect.set(child.manager, "readChildHistory", async () => "unreadable")
          return () => { Reflect.deleteProperty(child.manager, "readChildHistory") }
        }],
        ["it gives another answer between two polls", (child: ReturnType<typeof answeredWithOpenTodo>) => {
          child.messages.push(child.later("msg_3", "assistant", "More", { parentID: "msg_1", finish: "stop" }))
          return () => {}
        }],
      ] as const)("#when %s for a poll #then the wait starts over", async (_name, interrupt) => {
        const child = answeredWithOpenTodo("ses_todo_starts_over")
        await poll(child.manager, OPEN_TODOS_IDLE_POLLS - 1)
        const resume = interrupt(child)
        await poll(child.manager, 1)
        resume()
        await poll(child.manager, OPEN_TODOS_IDLE_POLLS - 2)
        const waiting = child.task.status
        await poll(child.manager, 2)
        await child.firstNotice()
        await child.manager.shutdown()
        expect(waiting).toBe("running")
        expect(child.task.status).toBe("completed")
      })

      test.each([
        ["throws", async () => { throw new Error("database is locked") }],
        ["answers with an error", async () => ({ error: { name: "UnknownError" } })],
      ] as const)("#when the read of the todos %s #then they do not count as done, and the notice says that they could not be read", async (_name, readTodos) => {
        const child = answeredWithOpenTodo("ses_todo_unreadable", readTodos)
        await poll(child.manager, 1)
        const status = child.task.status
        await poll(child.manager, OPEN_TODOS_IDLE_POLLS - 1)
        await child.firstNotice()
        await child.manager.shutdown()
        expect(status).toBe("running")
        expect(child.notices[0]).toContain("could not be read")
      })
    })

    test("#given a step that ended with stop but made a tool call #when session.idle and the next poll see it #then the child is held until its answer", async () => {
      // given
      const sessionID = "ses_event_stop_with_tool_call"
      const started = Date.now() - 60_000
      const call = { id: "prt_call", type: "tool", tool: "bash", state: { status: "completed", input: {}, output: "ok" } }
      const step: Message = {
        info: { id: "msg_2", role: "assistant", parentID: "msg_1", finish: "stop", time: { created: started + 20, completed: started + 30 } },
        parts: [{ type: "text", text: "Partial words" }, call],
      }
      const messages = [user(started), step]
      const child = setUp({ sessionID, status: { type: "idle" }, resumed: false, messages })

      // when
      await idleAfter(child.manager, sessionID, [
        { type: "message.part.updated", properties: { part: { ...call, sessionID, messageID: "msg_2" } } },
        updated(sessionID, step),
      ])
      const afterIdle = { status: child.task.status, reads: child.reads.length }
      await poll(child.manager, 1)
      const afterPoll = { status: child.task.status, calls: [...child.calls] }
      messages.push({
        info: { id: "msg_3", role: "assistant", parentID: "msg_1", finish: "stop", time: { created: started + 40, completed: started + 50 } },
        parts: [{ type: "text", text: "Done" }],
      })
      await poll(child.manager, 1)
      await child.firstNotice()
      await child.manager.shutdown()

      // then
      expect(afterIdle).toEqual({ status: "running", reads: 0 })
      expect(afterPoll).toEqual({ status: "running", calls: [] })
      expect(child.task.status).toBe("completed")
    })

    test("#given a tool-calls step and then a compaction summary #when session.idle arrives #then the summary does not let the child go", async () => {
      // given
      const sessionID = "ses_event_summary_after_tool_step"
      const started = Date.now() - 60_000
      const summary: Message = {
        info: { id: "msg_4", role: "assistant", parentID: "msg_1", summary: true, finish: "stop", time: { created: started + 50, completed: started + 60 } },
        parts: [{ type: "text", text: "Summary of the work so far" }],
      }
      const messages = [user(started), toolStep(started), summary]
      const child = setUp({ sessionID, status: { type: "idle" }, resumed: false, messages })

      // when
      await idleAfter(child.manager, sessionID, [output(sessionID), updated(sessionID, toolStep(started)), updated(sessionID, summary)])
      const reads = child.reads.length
      const held = { status: child.task.status, calls: [...child.calls] }
      await child.manager.shutdown()

      // then
      expect(reads).toBe(0)
      expect(held).toEqual({ status: "running", calls: [] })
      expect(child.notices).toEqual([])
    })
  })

  test.each([["a first run", false], ["a resumed child", true]] as const)("#given %s whose last step never finished, as a process that died in the middle of a step leaves it #when the prompt wait is over #then it completes, not before", async (_name, resumed) => {
    // given
    const sessionID = `ses_step_never_finished_${resumed}`
    const started = Date.now() - 60_000
    const messages: Message[] = [
      { info: { id: "msg_1", role: "user", time: { created: started + 10 } }, parts: [{ type: "text", text: "work" }] },
      { info: { id: "msg_2", role: "assistant", parentID: "msg_1", time: { created: started + 20 } }, parts: [{ type: "text", text: "Partial words" }] },
    ]
    const child = setUp({ sessionID, status: { type: "idle" }, resumed, messages })

    // when
    await poll(child.manager, UNANSWERED_PROMPT_IDLE_POLLS - 1)
    const before = { status: child.task.status, calls: [...child.calls] }
    await poll(child.manager, 1)
    await child.firstNotice()
    await child.manager.shutdown()

    // then
    expect(before).toEqual({ status: "running", calls: [] })
    expect(child.task.status).toBe("completed")
    expect(child.notices).toHaveLength(1)
    expect(child.notices[0]).toContain("\nstatus: completed\n")
  })

  test.each([["a first run", false], ["a resumed child", true]] as const)("#given %s that stays idle after a tool-calls step #when the prompt wait is over #then it completes, not before", async (_name, resumed) => {
    // given
    const sessionID = `ses_tool_calls_stop_${resumed}`
    const started = Date.now() - 60_000
    const messages: Message[] = [
      { info: { id: "msg_1", role: "user", time: { created: started + 10 } }, parts: [{ type: "text", text: "work" }] },
      { info: { id: "msg_2", role: "assistant", parentID: "msg_1", finish: "tool-calls", time: { created: started + 20, completed: started + 30 } },
        parts: [{ type: "text", text: "Partial words" }, { type: "tool", tool: "bash", state: { status: "completed", input: {}, output: "ok" } }] },
    ]
    const child = setUp({ sessionID, status: { type: "idle" }, resumed, messages })

    // when
    await poll(child.manager, UNANSWERED_PROMPT_IDLE_POLLS - 1)
    const before = { status: child.task.status, calls: [...child.calls] }
    await poll(child.manager, 1)
    await child.firstNotice()
    await child.manager.shutdown()

    // then
    expect(before).toEqual({ status: "running", calls: [] })
    expect(child.task.status).toBe("completed")
    expect(child.notices).toHaveLength(1)
    expect(child.notices[0]).toContain("\nstatus: completed\n")
  })

  test("#given two waiting prompts #when one reply answers the newer one #then both count as answered and that run's end aborts", async () => {
    // given
    const sessionID = "ses_one_reply_two_prompts"
    const started = Date.now() - 60_000
    const messages: Message[] = [
      ...childHistory(started, "partial", undefined),
      userAfter(started, [{ type: "text", text: "First extra" }]),
      { info: { id: "msg_4", role: "user", time: { created: started + 50 } }, parts: [{ type: "text", text: "Second extra" }] },
    ]
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, messages })
    await poll(child.manager, UNANSWERED_PROMPT_IDLE_POLLS)
    await child.firstNotice()
    const confirmed = trackConfirmations(child.manager)
    const now = Date.now()

    // when
    store(child.manager, messages, sessionID, { info: { id: "msg_5", role: "assistant", parentID: "msg_4", finish: "stop",
      time: { created: now, completed: now + 1 } }, parts: [{ type: "text", text: "Both extras done" }] })
    await confirmed(1)
    await poll(child.manager, 1)
    await child.noticeCount(2)
    await child.manager.shutdown()

    // then
    expect(child.task.status).toBe("completed")
    expect(child.notices).toHaveLength(2)
    expect(child.calls).toEqual(["abort"])
  })

  test("#given two waiting prompts and the first one's run cancelled #when the second is answered #then the task stays cancelled", async () => {
    // given
    const sessionID = "ses_cancelled_late_answer"
    const started = Date.now() - 60_000
    const messages: Message[] = [
      ...childHistory(started, "partial", undefined),
      userAfter(started, [{ type: "text", text: "First extra" }]),
      { info: { id: "msg_4", role: "user", time: { created: started + 50 } }, parts: [{ type: "text", text: "Second extra" }] },
    ]
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, messages })
    await poll(child.manager, UNANSWERED_PROMPT_IDLE_POLLS)
    await child.firstNotice()
    const confirmed = trackConfirmations(child.manager)
    const answer = (id: string, parentID: string, text: string): Message => {
      const now = Date.now()
      return { info: { id, role: "assistant", parentID, finish: "stop", time: { created: now, completed: now + 1 } }, parts: [{ type: "text", text }] }
    }
    store(child.manager, messages, sessionID, answer("msg_5", "msg_3", "First extra done"))
    await confirmed(1)
    await child.manager.cancelTask(child.task.id, { source: "test", skipNotification: true })
    const noticesAtCancel = child.notices.length

    // when
    store(child.manager, messages, sessionID, answer("msg_6", "msg_4", "Second extra done"))
    await poll(child.manager, 2)
    await child.manager.shutdown()

    // then
    expect(child.task.status).toBe("cancelled")
    expect(child.notices).toHaveLength(noticesAtCancel)
  })

  test("#given a child the prompt wait ends #when its prompt is answered while the notice is being queued #then the answer is its own run and nothing was aborted", async () => {
    // given
    const sessionID = "ses_answer_during_notice"
    const started = Date.now() - 60_000
    const messages: Message[] = [...childHistory(started, "partial", undefined), userAfter(started, [{ type: "text", text: "One more thing" }])]
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, messages })
    const confirmed = trackConfirmations(child.manager)
    const enqueue = child.manager["enqueueTaskNotice"].bind(child.manager)
    let answered = false
    child.manager["enqueueTaskNotice"] = async (...args: Parameters<typeof enqueue>) => {
      if (!answered) {
        answered = true
        const now = Date.now() + 1_000
        store(child.manager, messages, sessionID, { info: { id: "msg_4", role: "assistant", parentID: "msg_3", finish: "stop",
          time: { created: now, completed: now + 1 } }, parts: [{ type: "text", text: "The one more thing, done" }] })
      }
      return enqueue(...args)
    }

    // when
    await poll(child.manager, UNANSWERED_PROMPT_IDLE_POLLS)
    const callsAtFirstEnd = [...child.calls]
    await confirmed()
    await poll(child.manager, 1)
    await child.noticeCount(2)
    await child.manager.shutdown()

    // then
    expect(callsAtFirstEnd).toEqual([])
    expect(child.task.status).toBe("completed")
    expect(child.notices).toHaveLength(2)
  })

  test("#given a late run aborted before it wrote anything #when it ends #then the parent hears it was aborted, not a second COMPLETED", async () => {
    // given
    const sessionID = "ses_late_run_aborted"
    const started = Date.now() - 60_000
    const messages: Message[] = [...childHistory(started, "partial", undefined), userAfter(started, [{ type: "text", text: "One more thing" }])]
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, messages })
    await poll(child.manager, UNANSWERED_PROMPT_IDLE_POLLS)
    await child.firstNotice()
    const confirmed = trackConfirmations(child.manager)

    // when
    const now = Date.now() + 1_000
    store(child.manager, messages, sessionID, { info: { id: "msg_4", role: "assistant", parentID: "msg_3", time: { created: now, completed: now + 1 },
      error: { name: "MessageAbortedError", data: { message: "The operation was aborted." } } }, parts: [] })
    await confirmed()
    await poll(child.manager, MIN_ERRORED_IDLE_POLLS)
    await child.noticeCount(2)
    await child.manager.shutdown()

    // then
    expect(child.task.status).toBe("error")
    expect(child.notices).toHaveLength(2)
    expect(child.notices[1]).toContain("\nstatus: failed\n")
    expect(child.notices[1]).toContain("aborted")
  })

  test("#given a child with output, gone from the status map past the threshold #when its history and session.get fail once #then it stays running and completes on the next readable poll", async () => {
    // given
    const sessionID = "ses_unreadable_once"
    const child = setUp({ sessionID, status: async () => ({ data: {} }), resumed: false,
      messages: childHistory(Date.now() - 60_000, "partial", undefined) })
    child.task.consecutiveMissedPolls = MIN_SESSION_GONE_POLLS
    const session = (child.manager["client"] as unknown as { session: Record<string, (...args: unknown[]) => Promise<unknown>> }).session
    const failOnce = (name: string) => {
      const real = session[name]
      if (!real) throw new Error(`the fixture has no session.${name}`)
      let failed = false
      session[name] = async (...args: unknown[]) => {
        if (failed) return real.apply(session, args)
        failed = true
        throw new Error("Unable to connect. Is the computer able to access the url?")
      }
    }
    failOnce("messages")
    failOnce("get")

    // when
    await poll(child.manager, 1)
    const afterUnreadable = { status: child.task.status, notices: child.notices.length }
    await poll(child.manager, 1)
    await child.firstNotice()
    await child.manager.shutdown()

    // then
    expect(afterUnreadable).toEqual({ status: "running", notices: 0 })
    expect(child.task.status).toBe("completed")
    expect(child.notices).toHaveLength(1)
    expect(child.notices[0]).toContain("\nstatus: completed\n")
  })

  describe("history reads", () => {
    const OPEN_TODO = { id: "todo_1", content: "Finish the review", status: "in_progress", priority: "high" }
    const polls = 20

    test.each([["a first run", false], ["a resumed child", true]] as const)("#given %s idle with open todos #when it is polled 20 times #then each poll reads at most the newest messages once", async (_name, resumed) => {
      // given
      const sessionID = `ses_reads_todos_${resumed}`
      const child = setUp({ sessionID, status: { type: "idle" }, resumed, todos: [OPEN_TODO],
        messages: childHistory(Date.now() - 60_000, "partial", undefined) })

      // when
      await poll(child.manager, polls)
      await child.manager.shutdown()

      // then
      expect(child.task.status).toBe("running")
      expect(child.reads.length).toBeLessThanOrEqual(polls)
      expect(child.reads.every((limit) => limit !== undefined && limit <= 20)).toBe(true)
    })

    test.each([["a first run", false], ["a resumed child", true]] as const)("#given %s that finished and then got a prompt #when the prompt wait runs #then each poll reads at most the newest messages once", async (_name, resumed) => {
      // given
      const sessionID = `ses_reads_prompt_${resumed}`
      const started = Date.now() - 60_000
      const child = setUp({ sessionID, status: { type: "idle" }, resumed,
        messages: [...childHistory(started, "partial", undefined), userAfter(started, [{ type: "text", text: "One more thing" }])] })

      // when
      await poll(child.manager, UNANSWERED_PROMPT_IDLE_POLLS)
      await child.firstNotice()
      const reads = [...child.reads]
      await child.manager.shutdown()

      // then
      expect(child.task.status).toBe("completed")
      expect(reads.filter((limit) => limit === undefined)).toEqual([])
      // One read per poll, then the completion's check that the prompt still waits, and the notice's own read.
      expect(reads.length).toBeLessThanOrEqual(UNANSWERED_PROMPT_IDLE_POLLS + 2)
    })

    test("#given an idle child with 25 notices after its last turn #when it is polled #then its whole history is read again only after a new message or a change", async () => {
      // given
      const sessionID = "ses_reads_widen_once"
      const started = Date.now() - 60_000
      const error = { name: "ContextOverflowError", data: { message: TOO_LARGE } }
      const notice = (index: number) => noteAfter(started, "Paused by the parent", `msg_n${index}`, 100 + index)
      const messages = [...childHistory(started, "partial", error), ...Array.from({ length: 25 }, (_, index) => notice(index + 10))]
      const child = setUp({ sessionID, status: { type: "idle" }, resumed: false, messages })
      const wholeReads = () => child.reads.filter((limit) => limit === undefined).length

      // when
      await poll(child.manager, 5)
      const unchanged = wholeReads()
      messages.push(notice(50))
      await poll(child.manager, 2)
      const afterMessage = wholeReads()
      child.manager.handleEvent({ type: "message.updated", properties: { sessionID, info: { ...messages[0]?.info, sessionID } } })
      await poll(child.manager, 2)
      const afterChange = wholeReads()
      const status = child.task.status
      await child.manager.shutdown()

      // then
      expect([unchanged, afterMessage, afterChange]).toEqual([1, 2, 3])
      expect(status).toBe("running")
    })

    test("#given a long child whose newest messages are all notices #when it is polled #then the whole history is read to find its answer", async () => {
      // given
      const sessionID = "ses_reads_widen"
      const started = Date.now() - 60_000
      const notes: Message[] = Array.from({ length: 25 }, (_, index) => ({
        info: { id: `msg_n${String(index).padStart(2, "0")}`, role: "user", time: { created: started + 100 + index } },
        parts: [{ type: "text", text: "Paused by the parent", ignored: true }],
      }))
      const answered: Message = { info: { id: "msg_2", role: "assistant", parentID: "msg_1", finish: "stop",
        time: { created: started + 20, completed: started + 30 } }, parts: [{ type: "text", text: "The answer" }] }
      const child = setUp({ sessionID, status: { type: "idle" }, resumed: true,
        messages: [{ info: { id: "msg_1", role: "user", time: { created: started + 10 } }, parts: [{ type: "text", text: "work" }] }, answered, ...notes] })

      // when
      await poll(child.manager, 1)
      await child.firstNotice()
      await child.manager.shutdown()

      // then
      expect(child.task.status).toBe("completed")
      expect(child.reads).toContain(undefined)
    })
  })

  test("#given a child that completed past a wake=later note #when the later wake's prompt is answered #then that answer is its own run, reported once", async () => {
    // given
    const sessionID = "ses_later_wake"
    const started = Date.now() - 60_000
    const messages: Message[] = [...childHistory(started, "partial", undefined), noteAfter(started, "Look at this when you can")]
    const child = setUp({ sessionID, status: { type: "idle" }, resumed: true, messages })
    await poll(child.manager, 1)
    await child.firstNotice()
    const confirmed = trackConfirmations(child.manager)

    // when
    const now = Date.now() + 1_000
    const wake = { id: "msg_5", role: "user", time: { created: now } }
    const answer = { id: "msg_6", role: "assistant", parentID: "msg_5", finish: "stop", time: { created: now + 10, completed: now + 20 } }
    messages.push({ info: wake, parts: [{ type: "text", text: "You have an unread note" }] })
    child.manager.handleEvent({ type: "message.updated", properties: { sessionID, info: { ...wake, sessionID } } })
    messages.push({ info: answer, parts: [{ type: "text", text: "Read it: all fine" }] })
    child.manager.handleEvent({ type: "message.updated", properties: { sessionID, info: { ...answer, sessionID } } })
    await confirmed()
    await poll(child.manager, 1)
    await child.noticeCount(2)
    await poll(child.manager, 2)
    await child.manager.shutdown()

    // then
    expect(child.task.status).toBe("completed")
    expect(child.notices).toHaveLength(2)
    expect(child.notices[1]).toContain("\nstatus: completed\n")
  })

  test("#given a trailing prompt held in Vibeterm's start queue #when it stays idle past the prompt wait #then the child keeps running", async () => {
    // given
    const sessionID = "ses_start_queue"
    const started = Date.now() - 60_000
    const queued = { at: started + 45, state: "paused", mode: "soft", source: { kind: "api", client: "vibeterm.start-queue" },
      reason: "Waiting for a free working-session slot" }
    const messages = [...childHistory(started, "partial", undefined), userAfter(started, [{ type: "text", text: "Next step" }])]
    const child = setUp({ sessionID, status: { type: "idle", paused: queued }, storedPause: queued, resumed: true, messages })

    // when
    await poll(child.manager, UNANSWERED_PROMPT_IDLE_POLLS + 2)
    const calls = [...child.calls]
    await child.manager.shutdown()

    // then
    expect(child.task.status).toBe("running")
    for (const notice of child.notices) {
      expect(notice).not.toContain("\nstatus: completed\n")
      expect(notice).not.toContain("\nstatus: failed\n")
    }
    expect(calls.filter((call) => call !== "abort")).toEqual([])
  })

  test("#given a prompt after the errored step that a loop picks up #when the child turns busy and answers #then it keeps running until its answer completes it", async () => {
    // given
    const sessionID = "ses_picked_up"
    const started = Date.now() - 60_000
    const error = { name: "ContextOverflowError", data: { message: TOO_LARGE } }
    const messages: Message[] = [...childHistory(started, "partial", error), userAfter(started, [{ type: "text", text: "Try again, smaller" }])]
    const state = { type: "idle" }
    const child = setUp({ sessionID, status: async () => ({ data: { [sessionID]: state } }), resumed: true, messages })

    // when
    await poll(child.manager, MIN_ERRORED_IDLE_POLLS - 1)
    state.type = "busy"
    await poll(child.manager, 1)
    state.type = "idle"
    await poll(child.manager, MIN_ERRORED_IDLE_POLLS - 1)
    const whileWaiting = { status: child.task.status, notices: child.notices.length }
    messages.push({
      info: { id: "msg_4", role: "assistant", parentID: "msg_3", finish: "stop", time: { created: started + 50, completed: started + 60 } },
      parts: [{ type: "text", text: "Done, smaller" }],
    })
    await poll(child.manager, 1)
    await child.firstNotice()
    const calls = [...child.calls]
    await child.manager.shutdown()

    // then
    expect(whileWaiting).toEqual({ status: "running", notices: 0 })
    expect(child.task.status).toBe("completed")
    expect(child.notices).toHaveLength(1)
    expect(child.notices[0]).toContain("\nstatus: completed\n")
    expect(calls.filter((call) => call !== "abort")).toEqual([])
  })

  test("#given a parked child with output whose status read fails once #when session.idle fires #then the poll, not the idle event, decides and reports the park", async () => {
    // given
    const sessionID = "ses_status_flake"
    const started = Date.now() - 60_000
    let reads = 0
    const status = async () => (reads++ === 0
      ? { error: { name: "UnknownError" }, response: { status: 500 } }
      : { data: { [sessionID]: { type: "idle", paused: PARK } } })
    const messages = [
      ...childHistory(started, "partial", undefined),
    ]
    const child = setUp({ sessionID, status, storedPause: PARK, resumed: true, messages })

    // when
    await idleAfter(child.manager, sessionID, [])
    const afterIdle = child.task.status
    await poll(child.manager, 1)
    await child.firstNotice()
    await child.manager.shutdown()

    // then
    expect(afterIdle).toBe("running")
    expect(child.task.status).toBe("running")
    expect(child.notices).toHaveLength(1)
    expect(child.notices[0]).toContain("\nstatus: paused\n")
  })

  test("#given a client without a status method #when session.idle fires on a child with output #then it completes as before", async () => {
    // given
    const sessionID = "ses_no_status"
    const child = setUp({ sessionID, status: null, resumed: true, messages: childHistory(Date.now() - 60_000, "partial", undefined) })

    // when
    await idleAfter(child.manager, sessionID, [])
    await child.firstNotice()
    await child.manager.shutdown()

    // then
    expect(child.task.status).toBe("completed")
  })
})
