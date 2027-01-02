import { expect, jest, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { hostname, tmpdir } from "node:os"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { TaskRunStore } from "../running-jobs/task-run-store"
import { buildBackgroundTaskNotificationText } from "./background-task-notification-template"
import type { OpencodeClient } from "./opencode-client"
import { identifyRunWakePart, runWakePromptPart } from "./parent-wake-run-notice"
import { TaskRunRecovery } from "./task-run-recovery"
import type { BackgroundTask } from "./types"

const realSetImmediate = setImmediate
const afterReadyWork = () => new Promise<void>((resolve) => realSetImmediate(resolve))

test.each(["arming", "firing"] as const)("keeps durable run recovery for a later claim when denied while %s a retry", async (deniedWhile) => {
  const runId = randomUUID()
  const parentSessionId = `ses_${runId}`
  const task: BackgroundTask = {
    id: `bg_${runId}`, runId, parentSessionId, parentMessageId: "msg_parent", agent: "explore",
    description: "Read", prompt: "Read", status: "pending",
  }
  const owner = { id: randomUUID(), hostname: "127.0.0.1", port: 1 }
  const refusal = new Error("owner sealed")
  const store = new TaskRunStore()
  let sealed = deniedWhile === "arming"
  let historyReads = 0
  const terminal = {
    notification: buildBackgroundTaskNotificationText({
      task: { ...task, status: "completed" }, duration: "1s", statusText: "COMPLETED", allComplete: false, remainingCount: 1,
    }),
    shouldReply: false,
  }
  const receipt = runWakePromptPart(identifyRunWakePart(parentSessionId, terminal.notification), true)
  const recovery = new TaskRunRecovery({
    client: unsafeTestValue<OpencodeClient>({ session: { messages: async () => {
      historyReads++
      return { data: [{ info: { id: "msg_notice", role: "user" }, parts: [{ ...receipt, id: "prt_notice" }] },
        { info: { id: "msg_answer", role: "assistant", parentID: "msg_notice", finish: "stop", time: { created: 1, completed: 2 } }, parts: [{ id: "prt_answer", type: "text", text: "Read it." }] }] }
    } } }),
    directory: tmpdir(),
    ownerIdentity: async () => ({ owner }),
    queue: async () => { throw new Error("a stored local notice should not be queued again") },
    hasPendingWake: () => false,
    reserveOwnerWork: () => {
      if (sealed) throw refusal
      return { [Symbol.dispose]: () => undefined }
    },
  })
  jest.useFakeTimers()
  try {
    recovery.start(task, { owner })
    recovery.terminal(task, terminal)
    sealed = deniedWhile === "firing"
    jest.advanceTimersByTime(5_000)
    await afterReadyWork()
    expect(historyReads).toBe(0)
    expect(store.read(parentSessionId, runId)?.terminal).toEqual(terminal)

    sealed = false
    await recovery.recover(parentSessionId)
    expect(historyReads).toBe(1)
    expect(store.read(parentSessionId, runId)).toBeUndefined()
  } finally {
    recovery.close()
    jest.useRealTimers()
    store.remove(parentSessionId, runId)
  }
})

test("a person's choice is kept beside the task's own wake, and outlives the owner that stored it", async () => {
  const run = () => {
    const runId = randomUUID()
    const task: BackgroundTask = { id: `bg_${runId}`, runId, sessionId: `ses_child_${runId}`, parentSessionId: `ses_${runId}`, parentMessageId: "msg_parent",
      agent: "explore", description: "Read", prompt: "Read", status: "running" }
    return { ...task, runId }
  }
  const store = new TaskRunStore()
  const dead = { id: randomUUID(), hostname: hostname(), port: 1 }
  const gone = { owner: dead, ownerProcess: { pid: 999_999_999, start: "gone" } }
  const queued: boolean[] = []
  const recovery = (owner: typeof dead) => new TaskRunRecovery({
    client: unsafeTestValue<OpencodeClient>({ session: {
      get: async ({ path }: { path: { id: string } }) => ({ data: { id: path.id } }),
      messages: async () => ({ data: [] }),
      status: async () => ({ data: {} }),
    } }),
    directory: tmpdir(),
    ownerIdentity: async () => ({ owner }),
    queue: async (_, __, shouldReply) => { queued.push(shouldReply) },
    hasPendingWake: () => false,
  })
  const before = recovery(dead)
  const after = recovery({ id: randomUUID(), hostname: hostname(), port: 1 })
  const chosen = run()
  const untouched = run()
  try {
    for (const task of [chosen, untouched]) before.start(task, gone)
    before.setResultWake(chosen, "queue")
    expect(store.read(chosen.parentSessionId, chosen.runId)).toMatchObject({ resultWake: "queue" })
    expect(store.read(chosen.parentSessionId, chosen.runId)?.wake).toBeUndefined()
    // Written again once the child has its session.
    before.start({ ...chosen, resultWake: "queue" }, gone)
    before.close()

    // Both runs were cut off, which is a failure: it wakes the parent unless a person queued the result.
    await after.recover(chosen.parentSessionId)
    await after.recover(untouched.parentSessionId)
    expect(queued).toEqual([false, true])
  } finally {
    before.close()
    after.close()
    for (const task of [chosen, untouched]) store.remove(task.parentSessionId, task.runId)
  }
})
