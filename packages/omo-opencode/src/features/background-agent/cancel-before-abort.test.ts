/// <reference types="bun-types" />

import { noticeField } from "@oh-my-opencode/utils/background-notice"
import { afterEach, describe, expect, jest, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PluginInput } from "@opencode-ai/plugin"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { releaseAllPromptAsyncReservationsForTesting } from "../../shared/prompt-async-gate"
import { TaskRunStore } from "../running-jobs/task-run-store"
import { BackgroundManager } from "./manager"
import type { BackgroundTask } from "./types"

const PARENT = "ses-parent"
const CHILD = "ses-child"
const REFUSED = { error: { message: "session still active" } }
const STOPPED = { data: true }
const rigs: Array<{ manager: BackgroundManager; directory: string; answerAborts: () => void }> = []

afterEach(async () => {
  jest.useRealTimers()
  releaseAllPromptAsyncReservationsForTesting()
  for (const { manager, directory, answerAborts } of rigs.splice(0)) {
    answerAborts()
    await manager.shutdown()
    rmSync(directory, { recursive: true, force: true })
  }
})

const realSetImmediate = setImmediate
/** One event-loop turn drains the prompt gate's microtasks without a timed sleep. */
const settle = () => new Promise<void>((resolve) => realSetImmediate(resolve))

/** A running child with an answer. Each abort waits for the next entry of `aborts`; the child runs on until a test says it stopped. */
function cancelRig() {
  const directory = mkdtempSync(join(tmpdir(), "omo-cancel-"))
  const parent = `${PARENT}-${crypto.randomUUID()}`
  const aborts: Array<PromiseWithResolvers<unknown>> = []
  let answering = false
  const child = { busy: false, statusGate: undefined as Promise<void> | undefined, statusAsked: Promise.withResolvers<void>(), statusFails: false, historyHangs: false }
  /** What the durable store held of the parent's runs at each abort. */
  const storedAtAbort: unknown[][] = []
  const stored = () => new TaskRunStore().list(parent).map((run) => run.terminal?.notification)
  const messages: unknown[] = [
    { info: { id: "msg_1", role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "look" }] },
    {
      info: { id: "msg_2", role: "assistant", parentID: "msg_1", finish: "stop", time: { created: 2, completed: 3 } },
      parts: [{ type: "text", text: "half an answer" }],
    },
  ]
  const childPrompts: string[] = []
  const parentPrompts: string[] = []
  const parentPrompted = Promise.withResolvers<void>()
  /** Run when the child's launch agent is refused as unknown. */
  const refuse = { agent: undefined as string | undefined, then: () => {} }
  const client = {
    session: {
      status: async () => {
        if (child.statusGate) child.statusAsked.resolve()
        await child.statusGate
        if (child.statusFails) return { error: { message: "status unavailable" } }
        return { data: child.busy ? { [CHILD]: { type: "busy" } } : {} }
      },
      create: async () => ({ data: { id: CHILD } }),
      get: async ({ path }: { path: { id: string } }) => ({ data: { id: path.id, directory } }),
      prompt: async () => ({}),
      promptAsync: async ({ path, body }: { path: { id: string }; body: { agent?: string; parts: Array<{ text?: string }> } }) => {
        const text = body.parts.map((part) => part.text ?? "").join("\n")
        if (path.id === parent) {
          parentPrompts.push(text)
          parentPrompted.resolve()
          return {}
        }
        childPrompts.push(text)
        if (body.agent === refuse.agent) {
          refuse.then()
          throw new Error(`Agent not found: ${body.agent}`)
        }
        return {}
      },
      abort: () => {
        const answer = Promise.withResolvers<unknown>()
        aborts.push(answer)
        storedAtAbort.push(stored())
        if (answering) answer.resolve(STOPPED)
        return answer.promise
      },
      todo: async () => ({ data: [] }),
      messages: ({ path }: { path: { id: string } }) =>
        path.id === CHILD && child.historyHangs ? new Promise(() => {}) : Promise.resolve({ data: path.id === CHILD ? [...messages] : [] }),
    },
  }
  const manager = new BackgroundManager({
    pluginContext: unsafeTestValue<PluginInput>({
      project: { id: "test-project", worktree: directory, time: { created: Date.now() } },
      directory,
      worktree: directory,
      serverUrl: new URL("http://localhost:4096"),
      client,
    }),
    config: { defaultConcurrency: 1 },
  })
  const answerAborts = () => {
    answering = true
    for (const answer of aborts) answer.resolve(STOPPED)
  }
  rigs.push({ manager, directory, answerAborts })
  const poll = async (times = 1) => {
    for (let index = 0; index < times; index++) {
      await manager["pollRunningTasks"]()
      await settle()
    }
  }
  const launch = async (): Promise<BackgroundTask> => {
    const launched = await manager.launch({ description: "test task", prompt: "look", agent: "explore", parentSessionId: parent, parentMessageId: "msg-parent" })
    const task = manager["tasks"].get(launched.id)
    if (!task) throw new Error("the launched task is not tracked")
    return task
  }
  /** The slots the child's key takes, which a second child would need. */
  const slots = () => manager["concurrencyManager"].getCount("explore")
  return { manager, parent, child, aborts, messages, childPrompts, parentPrompts, parentPrompted: parentPrompted.promise, refuse, poll, launch, slots, stored, storedAtAbort }
}

async function runningChild(rig: ReturnType<typeof cancelRig>): Promise<BackgroundTask> {
  const task = await rig.launch()
  while (rig.childPrompts.length === 0) await settle()
  await settle()
  rig.child.busy = true
  task.startedAt = new Date(Date.now() - 60_000)
  return task
}

async function expectOneCancelNotice(rig: ReturnType<typeof cancelRig>): Promise<void> {
  await rig.parentPrompted
  await settle()
  expect(rig.parentPrompts).toHaveLength(1)
  expect(rig.parentPrompts[0]).toContain("status: cancelled")
}

describe("a cancel is recorded before the child's abort", () => {
  test.each(["poll", "idle", "error", "agent not found"] as const)(
    "#given an abort that is not answered yet #when the child's run ends by itself (%s) #then the parent gets one notice, cancelled",
    async (end) => {
      const rig = cancelRig()
      const task = await runningChild(rig)

      const cancelling = rig.manager.cancelTask(task.id)
      rig.child.busy = false
      if (end === "poll") await rig.poll()
      else if (end === "idle") rig.manager.handleEvent({ type: "session.idle", properties: { sessionID: CHILD } })
      else {
        const message = end === "error" ? "missing api key" : "Agent not found: explore"
        rig.manager.handleEvent({ type: "session.error", properties: { sessionID: CHILD, error: { name: "UnknownError", message, data: { message } } } })
      }
      await settle()
      rig.aborts[0]?.resolve(STOPPED)

      expect(await cancelling).toBe(true)
      expect(task.status).toBe("cancelled")
      await expectOneCancelNotice(rig)
    },
  )

  test("#given a launch about to send its prompt #when it is cancelled #then the prompt is never sent", async () => {
    const rig = cancelRig()
    const status = Promise.withResolvers<void>()
    rig.child.statusGate = status.promise
    const task = await rig.launch()
    await rig.child.statusAsked.promise
    expect(task.status).toBe("running")

    const cancelling = rig.manager.cancelTask(task.id, { skipNotification: true })
    status.resolve()
    await settle()
    rig.aborts[0]?.resolve(REFUSED)

    expect(await cancelling).toBe(true)
    await settle()
    expect(rig.childPrompts).toEqual([])
  })

  test("#given a child whose agent was not found #when it is cancelled before the fallback agent's prompt is sent #then that prompt is never sent", async () => {
    const rig = cancelRig()
    const status = Promise.withResolvers<void>()
    rig.refuse.agent = "explore"
    rig.refuse.then = () => {
      rig.child.statusGate = status.promise
    }
    const task = await rig.launch()
    await rig.child.statusAsked.promise
    expect(rig.childPrompts).toHaveLength(1)

    const cancelling = rig.manager.cancelTask(task.id, { skipNotification: true })
    status.resolve()
    await settle()
    rig.aborts[0]?.resolve(REFUSED)

    expect(await cancelling).toBe(true)
    await settle()
    expect(rig.childPrompts).toHaveLength(1)
  })

  test("#given a resumed child about to get its prompt #when it is cancelled #then the prompt is never sent", async () => {
    const rig = cancelRig()
    const task = await runningChild(rig)
    task.status = "completed"
    task.completedAt = new Date()
    rig.child.busy = false
    const status = Promise.withResolvers<void>()
    rig.child.statusGate = status.promise
    if (task.concurrencyKey) rig.manager["concurrencyManager"].release(task.concurrencyKey)
    task.concurrencyKey = undefined
    // The gate still holds the launch's own send, which would refuse the resume for that reason alone.
    releaseAllPromptAsyncReservationsForTesting()
    await rig.manager.resume({ sessionId: CHILD, prompt: "go on", parentSessionId: rig.parent, parentMessageId: "msg-2" })
    await rig.child.statusAsked.promise
    expect(task.status).toBe("running")

    const cancelling = rig.manager.cancelTask(task.id, { skipNotification: true })
    status.resolve()
    await settle()
    rig.aborts[0]?.resolve(STOPPED)

    expect(await cancelling).toBe(true)
    await settle()
    expect(rig.childPrompts.filter((text) => text.includes("go on"))).toEqual([])
  })

  test("#given an abort that is not answered yet #when OpenCode ends before the notice is ready #then the next process finds a cancelled run", async () => {
    const rig = cancelRig()
    const task = await runningChild(rig)
    expect(rig.stored()).toEqual([undefined])

    const cancelling = rig.manager.cancelTask(task.id)

    expect(rig.storedAtAbort).toEqual([[expect.stringContaining("\nstatus: cancelled\n")]])
    await rig.parentPrompted
    expect(rig.parentPrompts[0]).toContain("half an answer")
    expect(rig.stored()).toEqual([expect.stringContaining("half an answer")])
    rig.aborts[0]?.resolve(STOPPED)
    expect(await cancelling).toBe(true)
  })

  test("#given a person stops the task #then the stored cancel and the final notice say not to start it again", async () => {
    const rig = cancelRig()
    const task = await runningChild(rig)

    const stopping = rig.manager.stopBackgroundItem(rig.parent, task.id)
    const next = () => noticeField(rig.stored()[0] ?? "", "next")
    const atAbort = next()
    await rig.parentPrompted
    rig.aborts[0]?.resolve(STOPPED)

    expect(await stopping).toBe(true)
    expect(rig.parentPrompts[0]).toContain("half an answer")
    expect([atAbort, next()]).toEqual(Array(2).fill("do not start it again unless the user asks for it"))
    expect(noticeField(rig.parentPrompts[0] ?? "", "status")).toBe("cancelled")
  })

  test("#given a person queued the task's result #when OpenCode ends before the abort is answered #then the stored cancel starts no turn either", async () => {
    const rig = cancelRig()
    const task = await runningChild(rig)
    expect(rig.manager.setResultWake(rig.parent, task.id, "queue")).toEqual({ wake: "queue", late: false })

    const cancelling = rig.manager.cancelTask(task.id)

    expect(new TaskRunStore().list(rig.parent).map(({ terminal }) => terminal?.shouldReply)).toEqual([false])
    rig.aborts[0]?.resolve(STOPPED)
    expect(await cancelling).toBe(true)
  })

  test("#given an abort that is not answered yet #when OpenCode ends after a cancel nobody is told about #then the next process finds no run", async () => {
    const rig = cancelRig()
    const task = await runningChild(rig)

    const cancelling = rig.manager.cancelTask(task.id, { skipNotification: true })

    expect(rig.storedAtAbort).toEqual([[]])
    rig.aborts[0]?.resolve(STOPPED)
    await cancelling
  })

  test("#given a fork #when it is cancelled #then the parent is told, and the store holds, that it was cancelled", async () => {
    const rig = cancelRig()
    const task = await runningChild(rig)
    task.ownMessagesSince = 1

    const cancelling = rig.manager.cancelTask(task.id)
    rig.aborts[0]?.resolve(STOPPED)

    expect(await cancelling).toBe(true)
    await expectOneCancelNotice(rig)
    expect(rig.stored()).toEqual([expect.stringContaining("\nstatus: cancelled\n")])
  })
})

describe("a cancelled child that does not stop", () => {
  test("#given an abort that fails #when the child is still busy #then the abort is repeated until it stops, and only then its slot is free", async () => {
    const rig = cancelRig()
    const task = await runningChild(rig)
    const cancelling = rig.manager.cancelTask(task.id)
    rig.aborts[0]?.resolve(REFUSED)

    expect(await cancelling).toBe(true)
    expect(task.status).toBe("cancelled")
    expect(task.childAbort).toBe("open")
    expect(rig.slots()).toBe(1)

    await rig.poll()
    expect(rig.aborts).toHaveLength(2)
    await rig.poll()
    expect(rig.aborts).toHaveLength(2)
    rig.aborts[1]?.resolve(STOPPED)
    await settle()

    expect(task.childAbort).toBeUndefined()
    expect(rig.slots()).toBe(0)
    await rig.poll()
    expect(rig.aborts).toHaveLength(2)
    await expectOneCancelNotice(rig)
  })

  test("#given an abort that fails #when the child has stopped by itself #then its slot is free without another abort", async () => {
    const rig = cancelRig()
    const task = await runningChild(rig)
    const cancelling = rig.manager.cancelTask(task.id)
    rig.aborts[0]?.resolve(REFUSED)
    await cancelling
    rig.child.busy = false

    await rig.poll()

    expect(rig.aborts).toHaveLength(1)
    expect(rig.slots()).toBe(0)
    expect(task.childAbort).toBeUndefined()
  })

  test("#given a child that never stops #when five aborts have failed #then its slot is free and it is left alone", async () => {
    const rig = cancelRig()
    const task = await runningChild(rig)
    const cancelling = rig.manager.cancelTask(task.id)
    rig.aborts[0]?.resolve(REFUSED)
    await cancelling
    for (let tries = 2; tries <= 5; tries++) {
      expect(rig.slots()).toBe(1)
      await rig.poll()
      expect(rig.aborts).toHaveLength(tries)
      rig.aborts[tries - 1]?.resolve(REFUSED)
      await settle()
    }

    expect(rig.slots()).toBe(0)
    expect(task.childAbort).toBe("given up")
    await rig.poll(2)
    expect(rig.aborts).toHaveLength(5)
  })

  test("#given a cancelled child still being stopped #when a direct prompt starts another run and that is cancelled too #then no slot stays taken", async () => {
    const rig = cancelRig()
    const task = await runningChild(rig)
    const first = rig.manager.cancelTask(task.id, { skipNotification: true })
    rig.aborts[0]?.resolve(REFUSED)
    await first
    expect(rig.slots()).toBe(1)
    const prompt = { id: "msg_3", sessionID: CHILD, role: "user", time: { created: Date.now() + 1 } }
    const answer = { id: "msg_4", sessionID: CHILD, role: "assistant", parentID: "msg_3", time: { created: Date.now() + 2 } }
    rig.messages.push({ info: prompt, parts: [{ type: "text", text: "a person" }] })
    const message = (info: unknown) => unsafeTestValue<Parameters<BackgroundManager["handleEvent"]>[0]>({ type: "message.updated", properties: { sessionID: CHILD, info } })
    rig.manager.handleEvent(message(prompt))
    rig.manager.handleEvent(message(answer))
    while (task.status !== "running") await settle()
    expect(rig.slots()).toBe(0)

    const second = rig.manager.cancelTask(task.id, { skipNotification: true })
    rig.aborts[1]?.resolve(STOPPED)

    expect(await second).toBe(true)
    expect(task.childAbort).toBeUndefined()
    expect(rig.slots()).toBe(0)
  })

  test.each(["the history is never answered", "the statuses cannot be read"] as const)(
    "#given an abort that fails #when %s #then the slot is free after five tries and the child can be resumed",
    async (fault) => {
      const rig = cancelRig()
      const task = await runningChild(rig)
      const cancelling = rig.manager.cancelTask(task.id, { skipNotification: true })
      rig.aborts[0]?.resolve(REFUSED)
      await cancelling
      jest.useFakeTimers()
      const hangs = fault === "the history is never answered"
      if (hangs) rig.child.historyHangs = true
      else rig.child.statusFails = true

      for (let tries = 2; tries <= 5; tries++) {
        expect(rig.slots()).toBe(1)
        await rig.poll()
        if (hangs) jest.advanceTimersByTime(10_000)
        else rig.aborts[tries - 1]?.resolve(REFUSED)
        await settle()
      }

      expect(rig.aborts).toHaveLength(hangs ? 1 : 5)
      expect(rig.slots()).toBe(0)
      expect(task.childAbort).toBe("given up")
      jest.useRealTimers()
      rig.child.historyHangs = false
      rig.child.statusFails = false
      rig.child.busy = false
      releaseAllPromptAsyncReservationsForTesting()
      await rig.manager.resume({ sessionId: CHILD, prompt: "go on", parentSessionId: rig.parent, parentMessageId: "msg-2" })
      expect(task.status).toBe("running")
      expect(task.childAbort).toBeUndefined()
    },
  )

  test("#given an abort that fails #when somebody else has prompted the child since #then their run is not aborted", async () => {
    const rig = cancelRig()
    const task = await runningChild(rig)
    const cancelling = rig.manager.cancelTask(task.id)
    rig.aborts[0]?.resolve(REFUSED)
    await cancelling
    rig.messages.push({ info: { id: "msg_3", role: "user", time: { created: Date.now() + 1 } }, parts: [{ type: "text", text: "a person" }] })

    await rig.poll(2)

    expect(rig.aborts).toHaveLength(1)
    expect(rig.slots()).toBe(0)
  })

  test("#given a prompt sent just before the cancel #when it is stored after it #then the child is still aborted again", async () => {
    const rig = cancelRig()
    const task = await runningChild(rig)
    const cancelling = rig.manager.cancelTask(task.id)
    rig.aborts[0]?.resolve(REFUSED)
    await cancelling
    rig.messages.push({ info: { id: "msg_3", role: "user", time: { created: Date.now() + 1 } }, parts: [{ type: "text", text: rig.childPrompts[0] }] })

    await rig.poll()

    expect(rig.aborts).toHaveLength(2)
  })

  test("#given an abort that is not answered yet #when the child is resumed #then the new run waits for it", async () => {
    const rig = cancelRig()
    const task = await runningChild(rig)
    const cancelling = rig.manager.cancelTask(task.id, { skipNotification: true })
    const resuming = rig.manager.resume({ sessionId: CHILD, prompt: "go on", parentSessionId: rig.parent, parentMessageId: "msg-2" })
    await settle()
    expect(task.status).toBe("cancelled")

    rig.child.busy = false
    releaseAllPromptAsyncReservationsForTesting()
    rig.aborts[0]?.resolve(STOPPED)

    await cancelling
    await resuming
    expect(task.status).toBe("running")
  })

  test("#given a child still being stopped #when it is resumed #then the resume is refused", async () => {
    const rig = cancelRig()
    const task = await runningChild(rig)
    const cancelling = rig.manager.cancelTask(task.id, { skipNotification: true })
    rig.aborts[0]?.resolve(REFUSED)
    await cancelling

    const resuming = rig.manager.resume({ sessionId: CHILD, prompt: "go on", parentSessionId: rig.parent, parentMessageId: "msg-2" })

    await expect(resuming).rejects.toThrow("has not stopped yet")
    expect(task.status).toBe("cancelled")
  })

  test("#given a child still being stopped #when the manager shuts down #then it is aborted once more", async () => {
    const rig = cancelRig()
    const task = await runningChild(rig)
    const cancelling = rig.manager.cancelTask(task.id, { skipNotification: true })
    rig.aborts[0]?.resolve(REFUSED)
    await cancelling

    const closing = rig.manager.shutdown()
    await settle()
    expect(rig.aborts).toHaveLength(2)
    rig.aborts[1]?.resolve(STOPPED)
    await closing
  })
})
