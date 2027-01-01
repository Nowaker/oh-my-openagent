import { expect, jest, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import type { PluginInput } from "@opencode-ai/plugin"
import { awaitWithinTestBudget } from "../../../../../test-support/test-deadline"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import {
  DEFAULT_PROMPT_DISPATCH_TIMEOUT_MS,
  dispatchInternalPrompt,
  releaseAllPromptAsyncReservationsForTesting,
} from "../../shared/prompt-async-gate"
import { BackgroundManager, type BackgroundManagerConfig } from "./manager"
import type { ParentWakeSessionMessage } from "./parent-wake-session-message"

const idle = { queuedTasks: 0, runningTasks: 0, pendingParentWakes: 0 }
const waking = { ...idle, pendingParentWakes: 1 }
const realSetImmediate = setImmediate
const drainReadyWork = () => new Promise<void>((resolve) => realSetImmediate(resolve))

function fixture(client: object, options: Partial<BackgroundManagerConfig> = {}) {
  const directory = mkdtempSync(join(tmpdir(), "omo-owner-work-"))
  const sessionID = `ses_${basename(directory)}`
  const manager = new BackgroundManager({
    pluginContext: unsafeTestValue<PluginInput>({ directory, client }),
    config: { defaultConcurrency: 1 },
    ...options,
  })
  return {
    manager,
    sessionID,
    launch: { parentSessionId: sessionID, parentMessageId: "msg_parent", agent: "explore", description: "Read", prompt: "Read" },
    async close() {
      try {
        await manager.shutdown()
      } finally {
        await new Promise<void>((resolve) => setImmediate(resolve))
        releaseAllPromptAsyncReservationsForTesting()
        rmSync(directory, { recursive: true, force: true })
      }
    },
  }
}

test("counts a shifted launch as queued, a bound task as running, and no completed history as work", async () => {
  // given
  const lineage = Promise.withResolvers<void>()
  const creating = Promise.withResolvers<void>()
  const created = Promise.withResolvers<void>()
  const dispatched = Promise.withResolvers<void>()
  let holds = 0
  const { manager, sessionID, launch, close } = fixture({ session: {
    get: async ({ path }: { path: { id: string } }) => {
      await lineage.promise
      return { data: { id: path.id } }
    },
    create: async () => {
      creating.resolve()
      await created.promise
      return { data: { id: `${sessionID}_child` } }
    },
    status: async () => ({ data: {} }),
    messages: async () => ({ data: [] }),
    promptAsync: async () => { dispatched.resolve(); return { data: {} } },
    abort: async () => ({ data: true }),
  } }, {
    enableParentSessionNotifications: false,
    reserveOwnerWork: () => {
      holds++
      return { [Symbol.dispose]: () => { holds-- } }
    },
  })
  const firstStart = manager.launch(launch)
  try {
    // when
    expect(holds).toBe(1)
    lineage.resolve()
    const first = await firstStart
    await awaitWithinTestBudget(creating.promise, "child session creation")
    expect(holds).toBe(0)
    expect(manager.countOwnerWork()).toEqual({ ...idle, queuedTasks: 1 })

    created.resolve()
    await awaitWithinTestBudget(dispatched.promise, "child prompt")
    const second = await manager.launch(launch)
    expect(manager.countOwnerWork()).toEqual({ ...idle, queuedTasks: 1, runningTasks: 1 })
    const detach = manager.attachSyncContinuation(`${sessionID}_child`)
    expect(manager.countOwnerWork()).toEqual({ ...idle, queuedTasks: 1, runningTasks: 1 })

    // then
    expect(await manager.cancelTask(second.id, { skipNotification: true })).toBe(true)
    expect(await manager.cancelTask(first.id, { skipNotification: true })).toBe(true)
    expect(manager.getTask(first.id)?.status).toBe("cancelled")
    expect(manager.countOwnerWork()).toEqual({ ...idle, runningTasks: 1 })
    detach()
    expect(manager.countOwnerWork()).toEqual(idle)
  } finally {
    lineage.resolve()
    created.resolve()
    await Promise.allSettled([firstStart])
    await close()
  }
})

test("denies launch, resume, foreground adoption and notice before touching the SDK or queuing work", async () => {
  // given
  const denied = new Error("test owner is sealed")
  let reads = 0
  const session = {
    get: async () => { reads++; return { data: { id: "parent" } } },
    messages: async () => { reads++; return { data: [] } },
    abort: async () => ({ data: true }),
  }
  const { manager, sessionID, launch, close } = fixture({ session }, { reserveOwnerWork: () => { throw denied } })
  try {
    // when
    const attempts = await Promise.allSettled([
      manager.launch(launch),
      manager.resume({ ...launch, sessionId: "ses_resume_denied" }),
      manager.adoptForegroundSession({ ...launch, sessionId: "ses_adopt_denied", wake: "each", startedAt: new Date() }),
      manager.queueSessionNotice(sessionID, "notice"),
    ])

    // then
    expect(attempts).toEqual(Array.from({ length: 4 }, () => ({ status: "rejected", reason: denied })))
    expect(reads).toBe(0)
    expect(manager.getTasksByParentSession(sessionID)).toEqual([])
    expect(manager.listUndeliveredParentWakes()).toEqual([])
    expect(manager.countOwnerWork()).toEqual(idle)
  } finally {
    await close()
  }
})

test("counts the same parent once through notice preparation, deferral, dispatch and consumption", async () => {
  // given
  const preparing = Promise.withResolvers<void>()
  const prepared = Promise.withResolvers<void>()
  const sending = Promise.withResolvers<void>()
  const sent = Promise.withResolvers<void>()
  let active = true
  let holds = 0
  const { manager, sessionID, close } = fixture({ session: {
    status: async () => ({ data: active ? { [sessionID]: { type: "busy" } } : {} }),
    messages: async () => {
      preparing.resolve()
      await prepared.promise
      return { data: [] }
    },
    promptAsync: async () => {
      sending.resolve()
      await sent.promise
      return { data: {} }
    },
  } }, { reserveOwnerWork: () => {
    holds++
    return { [Symbol.dispose]: () => { holds-- } }
  } })

  try {
    // when
    const firstFlush = manager.awaitScheduledFlush(sessionID, manager.getScheduledFlushSettledCount(sessionID))
    const notice = manager.queueSessionNotice(sessionID, "notice")
    await awaitWithinTestBudget(preparing.promise, "notice context lookup")
    expect(holds).toBe(1)
    expect(manager.countOwnerWork()).toEqual(waking)
    prepared.resolve()
    await notice
    expect(holds).toBe(0)
    expect(manager.countOwnerWork()).toEqual(waking)
    await awaitWithinTestBudget(firstFlush, "busy-parent deferral")
    expect(manager.countOwnerWork()).toEqual(waking)

    active = false
    const nextFlush = manager.awaitScheduledFlush(sessionID, manager.getScheduledFlushSettledCount(sessionID))
    await awaitWithinTestBudget(sending.promise, "retry prompt dispatch")
    expect(manager.countOwnerWork()).toEqual(waking)
    sent.resolve()
    await awaitWithinTestBudget(nextFlush, "dispatched parent wake")
    expect(manager.countOwnerWork()).toEqual(waking)

    // then
    manager.handleEvent({ type: "message.updated", properties: { info: { id: "msg_answer", sessionID, role: "assistant" } } })
    expect(manager.countOwnerWork()).toEqual(idle)
  } finally {
    prepared.resolve()
    sent.resolve()
    await close()
  }
})

test("a parent that moved to another machine keeps its notice but is no work here once refused twice, and gets it once when it returns", async () => {
  // given
  let elsewhere = true
  const sent: string[] = []
  const { manager, sessionID, close } = fixture({ session: {
    status: async () => ({ data: {} }),
    messages: async () => ({ data: [] }),
    promptAsync: async ({ body }: { body: { parts: { text: string }[] } }) => {
      if (elsewhere) return { error: { code: "execution-home-elsewhere", machineId: "other", message: "the session lives on another machine" } }
      sent.push(body.parts.map(({ text }) => text).join("\n"))
      return { data: {} }
    },
  } })
  const flush = () => manager.awaitScheduledFlush(sessionID, manager.getScheduledFlushSettledCount(sessionID))
  try {
    // when
    const refused = flush()
    await manager.queueSessionNotice(sessionID, "an earlier process lost this monitor")
    expect(manager.countOwnerWork()).toEqual(waking)
    await awaitWithinTestBudget(refused, "refused parent wake")
    await drainReadyWork()
    // The ledger is written once a second, so one refusal can come before the notice is on disk.
    expect(manager.countOwnerWork()).toEqual(waking)
    await awaitWithinTestBudget(flush(), "second refusal")
    await drainReadyWork()

    // then
    expect(manager.countOwnerWork()).toEqual(idle)
    expect(manager.listUndeliveredParentWakes()).toMatchObject([
      { sessionID, notifications: ["an earlier process lost this monitor"], holdReason: "execution-home-elsewhere" },
    ])

    const again = flush()
    await manager.queueSessionNotice(sessionID, "a newer notice")
    expect(manager.countOwnerWork()).toEqual(waking)
    await awaitWithinTestBudget(again, "refusal of the newer notice")
    await drainReadyWork()
    expect(manager.countOwnerWork()).toEqual(waking)

    const delivered = flush()
    elsewhere = false
    await awaitWithinTestBudget(delivered, "parent wake after its return")
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain("an earlier process lost this monitor")
    expect(sent[0]).toContain("a newer notice")
    expect(manager.countOwnerWork()).toEqual(waking)
  } finally {
    await close()
  }
})

test("keeps a completed child's parent wake counted while its session tears down", async () => {
  const abortStarted = Promise.withResolvers<void>()
  const releaseChild = Promise.withResolvers<void>()
  const child = "ses_owner_work_completed_child"
  const parentHistory: ParentWakeSessionMessage[] = []
  const { manager, sessionID, close } = fixture({ session: {
    get: async ({ path }: { path: { id: string } }) => ({ data: { id: path.id } }),
    status: async () => ({ data: {} }),
    abort: async () => {
      abortStarted.resolve()
      await releaseChild.promise
      return { data: true }
    },
    todo: async () => ({ data: [] }),
    messages: async ({ path }: { path: { id: string } }) => ({
      data: path.id === child
        ? [{ info: { id: "msg_result", role: "assistant", finish: "stop", time: { created: Date.now(), completed: Date.now() } }, parts: [{ type: "text", text: "Result" }] }]
        : parentHistory,
    }),
    promptAsync: async ({ body }: { body: { parts: NonNullable<ParentWakeSessionMessage["parts"]> } }) => {
      parentHistory.push({ info: { id: "msg_parent_wake", role: "user" },
        parts: body.parts.map((part, index) => ({ ...part, id: `prt_parent_wake${index}` })) })
      return { data: {} }
    },
  } })
  try {
    const task = await manager.adoptForegroundSession({
      sessionId: child, parentSessionId: sessionID,
      agent: "explore", description: "Read", wake: "each", startedAt: new Date(Date.now() - 10_000),
    })
    const flushed = manager.awaitScheduledFlush(sessionID, manager.getScheduledFlushSettledCount(sessionID))
    manager.handleEvent({ type: "session.idle", properties: { sessionID: child } })
    await awaitWithinTestBudget(abortStarted.promise, "terminal child teardown")
    expect(manager.getTask(task.id)?.status).toBe("completed")
    expect(manager.countOwnerWork()).toEqual(waking)
    releaseChild.resolve()
    await awaitWithinTestBudget(flushed, "terminal child notice")
    expect(manager.countOwnerWork()).toEqual(waking)
    parentHistory.push({ info: { id: "msg_parent_result", parentID: "msg_parent_wake", role: "assistant",
      finish: "stop", time: { completed: 1 } }, parts: [{ type: "text", text: "I read the result" }] })
    manager.handleEvent({ type: "session.idle", properties: { sessionID } })
    await drainReadyWork()
    expect(manager.countOwnerWork()).toEqual(idle)
  } finally {
    releaseChild.resolve()
    await close()
  }
})

test("concurrent shutdown callers both wait for the in-progress teardown", async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const { manager, close } = fixture({}, { onShutdown: async () => { entered.resolve(); await release.promise } })
  try {
    const first = manager.shutdown()
    await awaitWithinTestBudget(entered.promise, "shutdown callback")
    const second = manager.shutdown()
    expect(await Promise.race([second.then(() => "done"), new Promise((resolve) => setImmediate(() => resolve("pending")))])).toBe("pending")
    release.resolve()
    await Promise.all([first, second])
  } finally {
    release.resolve()
    await close()
  }
})

test.each(["idle event", "fallback timer"] as const)("two receipt-only notices settle with one history read on the %s", async (trigger) => {
  jest.useFakeTimers()
  const history: ParentWakeSessionMessage[] = []
  let receiptReads = 0
  let counting = false
  const { manager, sessionID, close } = fixture({ session: {
    status: async () => ({ data: {} }),
    messages: async () => {
      if (counting) receiptReads++
      return { data: [...history] }
    },
    promptAsync: async ({ body }: { body: { parts: NonNullable<ParentWakeSessionMessage["parts"]> } }) => {
      history.push({ info: { role: "user", id: "msg_both" }, parts: body.parts.map((part, index) => ({ ...part, id: `prt_both${index}` })) })
      return {}
    },
  } })
  try {
    for (const id of ["c14e3d40-62b2-4301-8f3e-acde182f0001", "c14e3d40-62b2-4301-8f3e-acde182f0002"]) {
      await manager.queueSessionNotice(sessionID, `<system-reminder>\n[BACKGROUND TASK COMPLETED]\n<run-id>${id}</run-id>\n</system-reminder>`)
    }
    manager.handleEvent({ type: "session.idle", properties: { sessionID } })
    await drainReadyWork()
    jest.advanceTimersByTime(150)
    await drainReadyWork()
    expect(manager.listUndeliveredParentWakes()[0]?.notifications).toHaveLength(2)
    expect(history).toHaveLength(1)
    history.push({ info: { role: "assistant", parentID: "msg_both", finish: "stop", time: { completed: 1 } },
      parts: [{ type: "text", text: "Handled both results" }] })
    counting = true

    if (trigger === "idle event") manager.handleEvent({ type: "session.idle", properties: { sessionID } })
    else jest.advanceTimersByTime(5_000)
    await drainReadyWork()

    expect(receiptReads).toBe(1)
    expect(manager.hasPendingParentWake(sessionID)).toBe(false)
    expect(manager.listUndeliveredParentWakes()).toEqual([])
  } finally {
    jest.useRealTimers()
    await close()
  }
})

test("a running child still handles its own session error while it owes a keyed parent receipt", async () => {
  jest.useFakeTimers()
  const child = "ses_nested_parent_with_receipt"
  const { manager, sessionID, close } = fixture({ session: {
    get: async ({ path }: { path: { id: string } }) => ({ data: { id: path.id } }),
    status: async () => ({ data: {} }), messages: async () => ({ data: [] }), abort: async () => ({}),
    promptAsync: async () => ({}),
  } })
  try {
    const task = await manager.adoptForegroundSession({ sessionId: child, parentSessionId: sessionID,
      agent: "explore", description: "nested parent", wake: "each", startedAt: new Date() })
    await manager.queueSessionNotice(child, "<system-reminder>\n[BACKGROUND TASK COMPLETED]\n<run-id>c14e3d40-62b2-4301-8f3e-acde182f0001</run-id>\n</system-reminder>")
    manager.handleEvent({ type: "session.idle", properties: { sessionID: child } })
    await drainReadyWork()
    jest.advanceTimersByTime(150)
    await drainReadyWork()
    expect(manager.listUndeliveredParentWakes().find((wake) => wake.sessionID === child)?.notifications).toHaveLength(1)
    manager.handleEvent({ type: "session.error", properties: { sessionID: child,
      error: { name: "UnknownError", data: { message: "Agent not found" } } } })
    await drainReadyWork()
    expect(manager.getTask(task.id)?.status).toBe("interrupt")
  } finally {
    jest.useRealTimers()
    await close()
  }
})

test.each(["launch", "resume"] as const)("retains owner work for a %s SDK send after gate timeout and cancellation", async (kind) => {
  const sending = Promise.withResolvers<void>()
  const reply = Promise.withResolvers<{ data: object }>()
  const child = `ses_pending_${kind}_${crypto.randomUUID()}`
  let holds = 0
  const client = { session: {
    get: async ({ path }: { path: { id: string } }) => ({ data: { id: path.id } }),
    create: async () => ({ data: { id: child } }),
    status: async () => ({ data: {} }),
    messages: async () => ({ data: [] }),
    promptAsync: () => { sending.resolve(); return reply.promise },
    abort: async () => ({ data: true }),
  } }
  const { manager, sessionID, launch, close } = fixture(client, {
    enableParentSessionNotifications: false,
    reserveOwnerWork: () => {
      holds++
      return { [Symbol.dispose]: () => { holds-- } }
    },
  })

  jest.useFakeTimers()
  try {
    if (kind === "resume") {
      const previous = await manager.trackTask({ ...launch, taskId: `bg_${child}`, sessionId: child })
      await manager.cancelTask(previous.id, { skipNotification: true })
    }
    const task = await (kind === "launch" ? manager.launch(launch) : manager.resume({ ...launch, sessionId: child }))
    await awaitWithinTestBudget(sending.promise, `${kind} SDK send`)
    await drainReadyWork()

    expect(manager.hasActiveChildTasks(sessionID)).toBe(true)
    jest.advanceTimersByTime(DEFAULT_PROMPT_DISPATCH_TIMEOUT_MS)
    await drainReadyWork()
    const gate = await dispatchInternalPrompt({
      mode: "async", client, sessionID: child, source: "owner-work-probe", queueBehavior: "defer",
      input: { path: { id: child }, body: { parts: [{ type: "text", text: "probe" }] } },
    })
    expect(gate).toMatchObject({ status: "reserved", expiresAt: expect.any(Number) })

    expect(await manager.cancelTask(task.id, { skipNotification: true })).toBe(true)
    expect(manager.countOwnerWork()).toEqual(idle)
    expect(holds).toBe(1)
    reply.resolve({ data: {} })
    await drainReadyWork()
    expect(holds).toBe(0)
  } finally {
    reply.resolve({ data: {} })
    await drainReadyWork()
    jest.useRealTimers()
    await close()
  }
})
