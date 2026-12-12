import { expect, jest, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { createInternalAgentTextPart } from "../../shared/internal-initiator-marker"
import { TaskRunStore } from "../running-jobs/task-run-store"
import type { OpencodeClient } from "./opencode-client"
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
  const recovery = new TaskRunRecovery({
    client: unsafeTestValue<OpencodeClient>({ session: { messages: async () => {
      historyReads++
      return { data: [{ info: { id: "msg_notice", role: "user" }, parts: [createInternalAgentTextPart(`<run-id>${runId}</run-id>`)] }] }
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
    const terminal = { notification: "done", shouldReply: false }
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
