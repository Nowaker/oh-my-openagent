import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PluginInput, ToolContext } from "@opencode-ai/plugin"
import { awaitWithinTestBudget } from "../../../../../test-support/test-deadline"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { releaseAllPromptAsyncReservationsForTesting } from "../../shared/prompt-async-gate"
import { executeSync } from "../../tools/call-omo-agent/sync-executor"
import { SYNC_POLL_HANDED_OFF } from "../../tools/delegate-task/sync-foreground-handoff"
import { executeSyncTask } from "../../tools/delegate-task/sync-task"
import { BackgroundManager } from "./manager"
import type { BackgroundTask } from "./types"

const ROOT = "ses_live_root"
const LIMIT = "background_task.maxLiveDescendantsPerRoot=2"
let directory: string
let manager: BackgroundManager
let children: number
/** What the engine says of its sessions. */
let statuses: Record<string, object>
/** Resolved by the next prompt a background child gets. */
let prompted: PromiseWithResolvers<void>
/** Called with the child's session while its foreground call waits for it. */
let whileRunning: (sessionID: string) => unknown

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "omo-live-descendants-"))
  children = 0
  statuses = {}
  prompted = Promise.withResolvers()
  whileRunning = () => undefined
  manager = new BackgroundManager({
    pluginContext: unsafeTestValue<PluginInput>({ directory, client: { session: {
      get: async ({ path }: { path: { id: string } }) => ({ data: { id: path.id, directory } }),
      create: async () => ({ data: { id: `ses_live_child_${++children}` } }),
      status: async () => ({ data: statuses }), messages: async () => ({ data: [] }), todo: async () => ({ data: [] }),
      promptAsync: async () => { prompted.resolve(); return { data: {} } }, abort: async () => ({ data: true }),
    } } }),
    config: { defaultConcurrency: 10, maxLiveDescendantsPerRoot: 2 },
    enableParentSessionNotifications: false,
  })
})

afterEach(async () => {
  await manager.shutdown()
  releaseAllPromptAsyncReservationsForTesting()
  rmSync(directory, { recursive: true, force: true })
})

const launch = async () => {
  prompted = Promise.withResolvers()
  const { id } = await manager.launch({ description: "Work", prompt: "Work", agent: "explore", parentSessionId: ROOT, parentMessageId: "msg_parent" })
  await awaitWithinTestBudget(prompted.promise, "the child's prompt")
  const task = manager.getTask(id)
  if (task?.status !== "running") throw new Error(`the task is ${task?.status}`)
  return task
}
const finish = (task: BackgroundTask) =>
  unsafeTestValue<{ tryCompleteTask(task: BackgroundTask, source: string): Promise<boolean> }>(manager).tryCompleteTask(task, "test")
const goOn = (task: BackgroundTask) => {
  releaseAllPromptAsyncReservationsForTesting()
  return manager.resume({ sessionId: task.sessionId!, prompt: "Go on", parentSessionId: ROOT, parentMessageId: "msg_parent" })
}

const foreground: Record<string, () => Promise<string>> = {
  task: () => executeSyncTask(
    unsafeTestValue({ prompt: "Work", description: "Work", load_skills: [], run_in_background: false }),
    unsafeTestValue({ sessionID: ROOT, callID: "call", metadata: () => {} }),
    unsafeTestValue({ manager, client: { session: { abort: async () => ({}) } }, directory }),
    unsafeTestValue({ sessionID: ROOT }), "explore", undefined, undefined, undefined, undefined,
    unsafeTestValue({
      createSyncSession: async () => ({ ok: true, sessionID: `ses_live_sync_${++children}`, parentDirectory: directory }),
      sendSyncPrompt: async () => null,
      pollSyncSession: async (_ctx: unknown, _client: unknown, { sessionID }: { sessionID: string }) => (await whileRunning(sessionID)) ?? null,
      fetchSyncResult: async () => ({ ok: true, textContent: "Result" }),
    }),
  ),
  call_omo_agent: async () => executeSync(
    unsafeTestValue({ subagent_type: "explore", description: "Work", prompt: "Work", run_in_background: false }),
    unsafeTestValue<ToolContext>({ sessionID: ROOT, messageID: "msg", agent: "sisyphus", abort: new AbortController().signal, metadata: () => {} }),
    unsafeTestValue({ client: { session: { prompt: async () => ({ data: {} }), promptAsync: async () => ({ data: {} }), abort: async () => ({}) } } }),
    unsafeTestValue({
      createOrGetSession: async () => ({ sessionID: `ses_live_sync_${++children}`, isNew: true }),
      waitForCompletion: async (sessionID: string) => (await whileRunning(sessionID)) === SYNC_POLL_HANDED_OFF ? "handed-off" : undefined,
      processMessages: async () => "Result", setSessionFallbackChain: () => {}, clearSessionFallbackChain: () => {},
      handoff: { manager, ms: undefined },
    }),
    undefined,
    await manager.reserveSubagentSpawn(ROOT),
  ),
}

test("a continued task counts while it runs, and its end takes away only its own count", async () => {
  const continued = await launch()
  await launch()
  await finish(continued)
  await goOn(continued)
  expect(continued.status).toBe("running")
  await expect(manager.reserveSubagentSpawn(ROOT)).rejects.toThrow(LIMIT)

  await finish(continued)
  await launch()
  await expect(manager.reserveSubagentSpawn(ROOT)).rejects.toThrow(LIMIT)
})

test.each(Object.keys(foreground))("a foreground child of %s counts only while it runs", async (tool) => {
  const counted: boolean[] = []
  whileRunning = async () => {
    const other = await manager.reserveSubagentSpawn(ROOT)
    counted.push(await manager.reserveSubagentSpawn(ROOT).then(() => false, (error: Error) => error.message.includes(LIMIT)))
    other.release()
  }
  for (let call = 0; call < 3; call++) expect(await foreground[tool]!()).toContain("Result")
  expect(counted).toEqual([true, true, true])
})

test.each(Object.keys(foreground))("a child of %s that moves to the background counts until it ends there", async (tool) => {
  whileRunning = () => SYNC_POLL_HANDED_OFF
  expect(await foreground[tool]!()).toContain("still running")
  const [child] = manager.getTasksByParentSession(ROOT)
  const other = await manager.reserveSubagentSpawn(ROOT)
  await expect(manager.reserveSubagentSpawn(ROOT)).rejects.toThrow(LIMIT)

  await finish(child!)
  ;(await manager.reserveSubagentSpawn(ROOT)).release()
  other.release()
})

test("a waiting launch counts, a waiting continuation does not", async () => {
  const ended = await launch()
  await finish(ended)
  ended.status = "pending"
  ended.pendingResume = {}
  const waiting = await launch()
  waiting.status = "pending"
  const other = await manager.reserveSubagentSpawn(ROOT)
  await expect(manager.reserveSubagentSpawn(ROOT)).rejects.toThrow(LIMIT)
  other.release()
})

test("a subagent that is paused or parked does not count until it goes on, also past the limit", async () => {
  const poll = () => unsafeTestValue<{ pollRunningTasks(): Promise<void> }>(manager).pollRunningTasks()
  const waiting = [await launch(), await launch()]
  await expect(manager.reserveSubagentSpawn(ROOT)).rejects.toThrow(LIMIT)

  const paused = { at: 1, state: "paused", reason: "no account left", source: { kind: "api" } }
  statuses = Object.fromEntries(waiting.map(({ sessionId }) => [sessionId, { type: "idle", paused }]))
  await poll()
  expect(waiting.map(({ status }) => status)).toEqual(["running", "running"])
  const other = await launch()
  statuses[other.sessionId!] = { type: "busy" }
  ;(await manager.reserveSubagentSpawn(ROOT)).release()

  for (const { sessionId } of waiting) statuses[sessionId!] = { type: "busy" }
  await poll()
  await finish(other)
  await expect(manager.reserveSubagentSpawn(ROOT)).rejects.toThrow(LIMIT)
})

test("the subagents of another root do not count", async () => {
  await launch()
  const call = await manager.reserveSubagentSpawn(ROOT)
  await expect(manager.reserveSubagentSpawn(ROOT)).rejects.toThrow(LIMIT)
  const others = [await manager.reserveSubagentSpawn("ses_other_root"), await manager.reserveSubagentSpawn("ses_other_root")]
  for (const { release } of [call, ...others]) release()
})

test("a launch that fails leaves nothing counted", async () => {
  const internals = unsafeTestValue<{ beginDurableRun: (task: BackgroundTask) => Promise<void> }>(manager)
  const begin = internals.beginDurableRun
  internals.beginDurableRun = async () => { throw new Error("no record") }
  for (let attempt = 0; attempt < 3; attempt++) await expect(launch()).rejects.toThrow("no record")
  internals.beginDurableRun = begin
  await launch()
  await launch()
})
