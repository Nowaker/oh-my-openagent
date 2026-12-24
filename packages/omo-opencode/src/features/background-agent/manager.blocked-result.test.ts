import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { hostname, tmpdir } from "node:os"
import type { PluginInput } from "@opencode-ai/plugin"
import { awaitWithinTestBudget } from "../../../../../test-support/test-deadline"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { releaseAllPromptAsyncReservationsForTesting } from "../../shared/prompt-async-gate"
import { TaskRunStore } from "../running-jobs/task-run-store"
import { buildBackgroundTaskNotificationText } from "./background-task-notification-template"
import { BackgroundManager } from "./manager"
import { identifyRunWakePart, runWakePromptPart } from "./parent-wake-run-notice"

afterEach(() => releaseAllPromptAsyncReservationsForTesting())

function finishedRun() {
  const runId = randomUUID()
  const task = { id: `bg_${runId}`, runId, description: "Read", status: "completed" as const }
  return { runId, taskId: task.id, notice: buildBackgroundTaskNotificationText({ task, duration: "1s", statusText: "COMPLETED", allComplete: true, remainingCount: 0 }) }
}

test("a dead owner's result is delivered once although another result's receipt is stuck in the parent", async () => {
  const parent = `ses_${randomUUID()}`
  const now = Date.now()
  const [stuck, lost] = [finishedRun(), finishedRun()]
  const part = identifyRunWakePart(parent, stuck.notice)
  // The parent answered the first result with a tool call, then a newer message took the turn over: its receipt stays held.
  const history = [
    { info: { id: "msg_1", role: "user", time: { created: now - 60_000 } }, parts: [{ ...runWakePromptPart(part, false), id: "prt_1" }] },
    { info: { id: "msg_2", role: "assistant", parentID: "msg_1", finish: "tool-calls", time: { created: now - 59_000, completed: now - 50_000 } },
      parts: [{ id: "prt_2a", type: "text", text: "Checking" }, { id: "prt_2b", type: "tool", tool: "bash", state: { status: "completed", time: { start: now - 58_000, end: now - 51_000 } } }] },
    { info: { id: "msg_3", role: "user", time: { created: now - 55_000 } }, parts: [{ id: "prt_3", type: "text", text: "newer message" }] },
    { info: { id: "msg_4", role: "assistant", parentID: "msg_3", finish: "stop", time: { created: now - 49_000, completed: now - 48_000 } }, parts: [{ id: "prt_4", type: "text", text: "Done" }] },
  ]
  const sent: string[] = []
  const delivered = Promise.withResolvers<void>()
  const client = { session: {
    messages: async () => ({ data: history, response: { headers: new Headers() } }),
    status: async () => ({ data: {} }),
    get: async () => ({ data: { id: parent } }),
    abort: async () => ({ data: true }),
    promptAsync: async ({ body }: { body: { parts: { text: string }[] } }) => {
      sent.push(...body.parts.map(({ text }) => text))
      if (sent.some((text) => text.includes(lost.runId))) delivered.resolve()
      return { data: {} }
    },
  } }
  const store = new TaskRunStore()
  store.write({ version: 1, runId: lost.runId, taskId: lost.taskId, parentSessionId: parent, directory: tmpdir(), description: "Read", agent: "explore",
    startedAt: now - 120_000, owner: { id: randomUUID(), hostname: hostname(), port: 1 }, ownerProcess: { pid: 2 ** 30, start: "gone" },
    terminal: { notification: lost.notice, shouldReply: true } })
  const manager = new BackgroundManager({ pluginContext: unsafeTestValue<PluginInput>({ client, directory: tmpdir() }), enableParentSessionNotifications: true })
  try {
    manager.restoreParentWakeReceipt(parent, { notice: stuck.notice, part, shouldReply: true, dispatchedAt: now - 60_000 })
    await manager.recoverInterruptedTaskRuns(parent)
    await awaitWithinTestBudget(delivered.promise, "delivery of the lost result")

    // The prompt is not in the history yet, so its receipt is what stops the next pass from sending it again.
    await manager.recoverInterruptedTaskRuns(parent)
    expect(sent.filter((text) => text.includes(lost.runId))).toHaveLength(1)
    expect(sent.filter((text) => text.includes(stuck.runId))).toEqual([])
    expect(manager.listUndeliveredParentWakes().flatMap((wake) => wake.notifications).sort()).toEqual([lost.notice, stuck.notice].sort())
  } finally {
    await manager.shutdown()
    store.remove(parent, lost.runId)
  }
})
