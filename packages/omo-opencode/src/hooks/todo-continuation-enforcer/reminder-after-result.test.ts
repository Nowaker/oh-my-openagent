import { afterEach, beforeEach, expect, jest, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import type { PluginInput } from "@opencode-ai/plugin"

import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { BackgroundManager } from "../../features/background-agent"
import { _resetForTesting } from "../../features/claude-code-session-state"
import { releaseAllPromptAsyncReservationsForTesting } from "../shared/prompt-async-gate"
import { createTodoContinuationEnforcer } from "."
import { COUNTDOWN_SECONDS } from "./constants"

type Part = { readonly type: string; readonly text?: string; readonly id?: string }
type Message = { readonly info: Record<string, unknown>; readonly parts: readonly Part[] }

const REMINDER = "Incomplete tasks remain in your todo list."
const realSetImmediate = setImmediate

async function settle(): Promise<void> {
  for (let round = 0; round < 5; round++) await new Promise<void>((resolve) => realSetImmediate(resolve))
}

/** A session with an open todo, the real background manager and the real reminder, which see its events in the plugin's order. */
function parentSession({ onShutdown, ...options }: { readonly isContinuationStopped?: () => boolean; readonly onShutdown?: () => Promise<void> } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "omo-reminder-after-result-"))
  const sessionID = `ses_${basename(directory)}`
  const history: Message[] = []
  const held: PromiseWithResolvers<void>[] = []
  let holdReads = false
  let ending: Promise<void> | undefined
  let onStatusRead: (() => Promise<void> | undefined) | undefined
  let busy = false
  let count = 0
  let toasts = 0
  const client = { session: {
    get: async ({ path }: { path: { id: string } }) => ({ data: { id: path.id } }),
    status: async () => {
      const data = busy ? { [sessionID]: { type: "busy" } } : {}
      await onStatusRead?.()
      return { data }
    },
    todo: async () => ({ data: [{ id: "todo-1", content: "Use the result", status: "in_progress", priority: "high" }] }),
    messages: async () => {
      const data = [...history]
      if (holdReads) {
        const read = Promise.withResolvers<void>()
        held.push(read)
        await read.promise
      }
      return { data }
    },
    promptAsync: async ({ body }: { body: { parts: readonly Part[] } }) => {
      const id = `msg_user${++count}`
      history.push({ info: { id, role: "user", agent: "sisyphus", time: { created: Date.now() } },
        parts: body.parts.map((part, index) => ({ ...part, id: `prt_${id}_${index}` })) })
      return { data: {} }
    },
  }, tui: { showToast: async () => { toasts++; return {} } } }
  const pluginContext = unsafeTestValue<PluginInput>({ directory, client })
  const manager = new BackgroundManager({ pluginContext, ...(onShutdown ? { onShutdown } : {}) })
  const enforcer = createTodoContinuationEnforcer(pluginContext, { backgroundManager: manager, ...options })

  const emit = async (type: string, properties: Record<string, unknown>) => {
    manager.handleEvent({ type, properties })
    await enforcer.handler({ event: { type, properties } })
  }
  const answer = (info: Record<string, unknown> = { finish: "stop" }) => {
    history.push({ info: { id: `msg_answer${++count}`, role: "assistant", agent: "sisyphus", providerID: "openai", modelID: "gpt-5",
      parentID: history.findLast((message) => message.info.role === "user")?.info.id, time: { created: Date.now(), completed: Date.now() }, ...info },
    parts: [{ type: "text", text: "I read the result" }] })
  }
  return {
    manager, enforcer, sessionID, emit, answer,
    reminders: () => history.flatMap(({ parts }) => parts).filter((part) => part.text?.includes(REMINDER)).length,
    /** Countdown notices on the screen. */
    toasts: () => toasts,
    prepareNotice: () => unsafeTestValue<{ trackNotificationPreparation(sessionID: string): Disposable }>(manager).trackNotificationPreparation(sessionID),
    /** Background results reach the session and start a turn. */
    async result(...runs: readonly number[]) {
      for (const run of runs) {
        await manager.queueSessionNotice(sessionID,
          `<system-reminder>\n[BACKGROUND TASK COMPLETED]\n<run-id>c14e3d40-62b2-4301-8f3e-acde182f000${run}</run-id>\n</system-reminder>`)
      }
      for (let step = 0; step < 3; step++) {
        await settle()
        jest.advanceTimersByTime(150)
      }
      await settle()
      await this.turnStarts()
    },
    async turnStarts() {
      busy = true
      await emit("session.status", { sessionID, status: { type: "busy" } })
    },
    /** The turn ends, and the manager's look at the history for the result's receipt takes until `release`. */
    async idles() {
      busy = false
      holdReads = true
      await emit("session.status", { sessionID, status: { type: "idle" } })
      // Like OpenCode, which does not wait for a plugin's answer to an event.
      ending = emit("session.idle", { sessionID })
      await settle()
    },
    async release() {
      holdReads = false
      for (const read of held.splice(0)) read.resolve()
      await ending
      await settle()
    },
    /** Lets the countdown end and stops at the gate's last look before it sends, whether the session is paused. Returns what lets it go on. */
    async untilLastLook() {
      const look = Promise.withResolvers<void>()
      let reads = 0
      onStatusRead = () => (++reads === 2 ? look.promise : undefined)
      await this.countdown()
      expect(reads).toBe(2)
      return async () => {
        onStatusRead = undefined
        look.resolve()
        await settle()
      }
    },
    async countdown(rounds = 1) {
      await settle()
      for (let round = 0; round < rounds; round++) {
        jest.advanceTimersByTime(COUNTDOWN_SECONDS * 1000)
        await settle()
      }
    },
    async close() {
      await this.release()
      enforcer.dispose()
      await manager.shutdown()
      rmSync(directory, { recursive: true, force: true })
    },
  }
}

let parent: ReturnType<typeof parentSession>

beforeEach(() => {
  jest.useFakeTimers()
  releaseAllPromptAsyncReservationsForTesting()
  _resetForTesting()
})

afterEach(async () => {
  await parent.close()
  jest.useRealTimers()
  releaseAllPromptAsyncReservationsForTesting()
  _resetForTesting()
})

test("the turn that read a background result is followed by one reminder once the result's receipt is settled", async () => {
  parent = parentSession()
  await parent.result(1)
  parent.answer()

  await parent.idles()
  expect(parent.manager.hasPendingParentWake(parent.sessionID)).toBe(true)
  await parent.countdown()
  expect(parent.reminders()).toBe(0)

  await parent.release()
  expect(parent.manager.hasPendingParentWake(parent.sessionID)).toBe(false)
  await parent.countdown(10)
  expect(parent.reminders()).toBe(1)
})

test("two results read in one turn are followed by one reminder", async () => {
  parent = parentSession()
  await parent.result(1, 2)
  parent.answer()
  await parent.idles()
  await parent.release()
  await parent.countdown(10)
  expect(parent.reminders()).toBe(1)
})

test("an answer stored after the session went idle is found by the receipt's own check, and the reminder follows", async () => {
  parent = parentSession()
  await parent.result(1)
  await parent.idles()
  await parent.release()
  expect(parent.manager.hasPendingParentWake(parent.sessionID)).toBe(true)

  parent.answer()
  await parent.emit("message.updated", { info: { id: "msg_answer", sessionID: parent.sessionID, role: "assistant", finish: "stop", time: { completed: Date.now() } } })
  await parent.countdown(10)
  expect(parent.reminders()).toBe(1)
})

test("a result that turns out to need no notice is followed by the reminder as well", async () => {
  parent = parentSession()
  await parent.result(1)
  parent.answer()
  const preparation = parent.prepareNotice()
  await parent.idles()
  await parent.release()
  await parent.countdown()
  expect(parent.reminders()).toBe(0)

  preparation[Symbol.dispose]()
  await parent.countdown()
  expect(parent.reminders()).toBe(1)
})

test.each(["stored with the turn", "reported after the idle"])("no reminder after a person's Stop, %s", async (when) => {
  parent = parentSession()
  await parent.result(1)
  parent.answer(when === "stored with the turn" ? { finish: "stop", ended: "cancel" } : undefined)
  await parent.idles()
  if (when === "reported after the idle") {
    await parent.emit("message.updated", { info: { id: "msg_stopped", sessionID: parent.sessionID, role: "assistant", ended: "cancel" } })
  }
  await parent.release()
  expect(parent.manager.hasPendingParentWake(parent.sessionID)).toBe(false)
  await parent.countdown(10)
  expect(parent.reminders()).toBe(0)
})

test("no reminder once the person has stopped the session's continuation", async () => {
  let stopped = false
  parent = parentSession({ isContinuationStopped: () => stopped })
  await parent.result(1)
  parent.answer()
  await parent.idles()
  stopped = true
  await parent.release()
  await parent.countdown(10)
  expect(parent.reminders()).toBe(0)
})

test("no reminder for a session whose host refuses it, such as a coordinator", async () => {
  const key = "__vibetermContinuationAuthorityV1"
  const original: unknown = Reflect.get(globalThis, key)
  parent = parentSession()
  const binding = { version: 1, sessionId: parent.sessionID, machineId: process.env.VIBETERM_MACHINE_ID ?? "host", generation: "generation", scopeId: "scope" }
  const asked: string[] = []
  let remind = false
  Reflect.set(globalThis, key, {
    binding: () => binding, capture: (_sessionID: string, plan: unknown) => ({ binding, plan }), validate: () => true, stop: () => {}, freshPlan: () => {},
    todoReminder: (sessionID: string) => { asked.push(sessionID); return { version: 1, remind, reason: "coordinator" } },
  })
  try {
    await parent.result(1)
    parent.answer()
    await parent.idles()
    await parent.release()
    await parent.countdown(10)
    expect(asked).toEqual([parent.sessionID])
    expect(parent.reminders()).toBe(0)

    remind = true
    await parent.idles()
    await parent.release()
    await parent.countdown()
    expect(parent.reminders()).toBe(1)
  } finally {
    Reflect.set(globalThis, key, original)
  }
})

test("no reminder while another background task runs", async () => {
  parent = parentSession()
  await parent.result(1)
  await parent.manager.adoptForegroundSession({ sessionId: `${parent.sessionID}_child`, parentSessionId: parent.sessionID,
    agent: "explore", description: "Still at it", wake: "each", startedAt: new Date() })
  parent.answer()
  await parent.idles()
  await parent.release()
  expect(parent.manager.hasPendingParentWake(parent.sessionID)).toBe(false)
  await parent.countdown()
  expect({ reminders: parent.reminders(), toasts: parent.toasts() }).toEqual({ reminders: 0, toasts: 0 })
})

test("a turn that starts before the receipt is settled takes the question over: one reminder, at its own end", async () => {
  parent = parentSession()
  await parent.result(1)
  parent.answer()
  await parent.idles()
  await parent.turnStarts()
  await parent.release()
  await parent.countdown(10)
  expect({ reminders: parent.reminders(), toasts: parent.toasts() }).toEqual({ reminders: 0, toasts: 0 })

  await parent.idles()
  await parent.release()
  await parent.countdown(10)
  expect(parent.reminders()).toBe(1)
})

test.each(["the session is deleted", "the process shuts down"])("nothing is asked any more once %s", async (what) => {
  parent = parentSession()
  await parent.result(1)
  parent.answer()
  await parent.idles()
  let shutdown: Promise<void> | undefined
  if (what === "the session is deleted") await parent.emit("session.deleted", { info: { id: parent.sessionID } })
  else shutdown = parent.manager.shutdown()
  await parent.release()
  await parent.countdown(10)
  await shutdown
  expect(parent.reminders()).toBe(0)
})

test("a session asked again in the meantime is not asked a second time when the result settles", async () => {
  parent = parentSession()
  let pending = true
  let settled: (() => void) | undefined
  let prompts = 0
  const enforcer = createTodoContinuationEnforcer(unsafeTestValue<PluginInput>({ directory: "/unwritten", client: {
    tui: { showToast: async () => ({}) },
    session: {
      status: async () => ({ data: {} }),
      todo: async () => ({ data: [{ id: "todo-1", content: "Use the result", status: "pending", priority: "high" }] }),
      messages: async () => ({ data: [] }),
      promptAsync: async () => { prompts++; return {} },
    },
  } }), { backgroundManager: unsafeTestValue<BackgroundManager>({
    getTasksByParentSession: () => [], hasPendingParentWake: () => pending,
    onceParentWakeSettled: (_sessionID: string, listener: () => void) => { settled = listener; return () => { settled = undefined } },
  }) })
  const idle = { event: { type: "session.idle", properties: { sessionID: "ses_asked_twice" } } }
  await enforcer.handler(idle)
  pending = false
  await enforcer.handler(idle)
  await parent.countdown(5)
  expect(prompts).toBe(1)

  settled?.()
  await parent.countdown(5)
  enforcer.dispose()
  expect(prompts).toBe(1)
})

test("the manager reports a settled result once, not while anything is still owed and not once it shuts down", async () => {
  const closing = Promise.withResolvers<void>()
  parent = parentSession({ onShutdown: () => closing.promise })
  let reports = 0
  await parent.result(1)
  parent.answer()
  const preparation = parent.prepareNotice()
  parent.manager.onceParentWakeSettled(parent.sessionID, () => { reports++ })
  parent.manager.handleEvent({ type: "session.idle", properties: { sessionID: parent.sessionID } })
  await settle()
  expect(reports).toBe(0)
  preparation[Symbol.dispose]()
  await settle()
  parent.prepareNotice()[Symbol.dispose]()
  await settle()
  expect(reports).toBe(1)

  const late = parent.prepareNotice()
  parent.manager.onceParentWakeSettled(parent.sessionID, () => { reports++ })
  const shutdown = parent.manager.shutdown()
  late[Symbol.dispose]()
  await settle()
  closing.resolve()
  await shutdown
  expect(reports).toBe(1)
})

test("a notice without a run, stored without a turn, is followed by the reminder once its timer has confirmed it", async () => {
  parent = parentSession()
  parent.answer()
  await parent.manager.queueSessionNotice(parent.sessionID, "An earlier process lost this monitor", false)
  await parent.idles()
  await parent.release()
  await parent.countdown()
  expect({ owed: parent.manager.hasPendingParentWake(parent.sessionID), reminders: parent.reminders() }).toEqual({ owed: true, reminders: 0 })

  await parent.countdown(10)
  expect({ owed: parent.manager.hasPendingParentWake(parent.sessionID), reminders: parent.reminders() }).toEqual({ owed: false, reminders: 1 })
})

test("a notice without a run that is sent again is still owed: no countdown starts", async () => {
  parent = parentSession()
  parent.answer()
  await parent.manager.queueSessionNotice(parent.sessionID, "An earlier process lost this monitor")
  await parent.idles()
  await parent.release()
  let sentAgain = false
  for (let round = 0; round < 5 && !sentAgain; round++) {
    await parent.countdown()
    sentAgain = [...unsafeTestValue<{ parentWakeNotifier: { getPendingParentWakes(): Map<string, { noAssistantOutputRetryCount?: number }> } }>(parent.manager)
      .parentWakeNotifier.getPendingParentWakes().values()].some((wake) => wake.noAssistantOutputRetryCount === 1)
  }
  expect({ sentAgain, toasts: parent.toasts() }).toEqual({ sentAgain: true, toasts: 0 })
})

test("a deleted session's listener is taken away, and so is one whose reminder state is dropped", async () => {
  parent = parentSession()
  const waiting = () => unsafeTestValue<{ parentWakeSettledListeners: Map<string, unknown> }>(parent.manager).parentWakeSettledListeners.size
  await parent.result(1)
  parent.answer()
  parent.manager.onceParentWakeSettled(parent.sessionID, () => {})
  parent.manager.handleEvent({ type: "session.deleted", properties: { info: { id: parent.sessionID } } })
  expect(waiting()).toBe(0)

  await parent.idles()
  expect(waiting()).toBe(1)
  parent.enforcer.dispose()
  expect(waiting()).toBe(0)
})

test("the reminder goes out after the gate's last look when nothing happened", async () => {
  parent = parentSession()
  parent.answer()
  await parent.idles()
  await parent.release()
  const goOn = await parent.untilLastLook()
  await goOn()
  expect(parent.reminders()).toBe(1)
})

test.each(["a person's Stop, stored with the turn", "a person's Stop, as an abort", "/stop-continuation", "a new turn", "the session's deletion"])(
  "no reminder when %s is reported during the gate's last look", async (what) => {
    parent = parentSession()
    parent.answer()
    await parent.idles()
    await parent.release()
    const goOn = await parent.untilLastLook()
    const { sessionID } = parent
    if (what === "a person's Stop, stored with the turn") await parent.emit("message.updated", { info: { id: "msg_stopped", sessionID, role: "assistant", ended: "cancel" } })
    else if (what === "a person's Stop, as an abort") await parent.emit("session.error", { sessionID, error: { name: "MessageAbortedError", data: { requester: "tui" } } })
    else if (what === "/stop-continuation") parent.enforcer.cancelAllCountdowns()
    else if (what === "a new turn") await parent.turnStarts()
    else await parent.emit("session.deleted", { info: { id: sessionID } })
    await goOn()
    expect(parent.reminders()).toBe(0)
  })

test.each(["the answer's closing update", "a last part of the answer", "an update of the message it answered"])(
  "the reminder still goes out when %s is reported during the gate's last look", async (what) => {
    parent = parentSession()
    parent.answer()
    await parent.idles()
    await parent.release()
    const goOn = await parent.untilLastLook()
    const { sessionID } = parent
    if (what === "a last part of the answer") await parent.emit("message.part.updated", { part: { id: "prt_last", messageID: "msg_answer1", sessionID, type: "step-finish" } })
    else if (what === "an update of the message it answered") await parent.emit("message.updated", { info: { id: "msg_user0", sessionID, role: "user" } })
    else await parent.emit("message.updated", { info: { id: "msg_answer1", sessionID, role: "assistant", finish: "stop", time: { completed: Date.now() } } })
    await goOn()
    expect(parent.reminders()).toBe(1)
  })
