/// <reference types="bun-types" />

import { expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import type { PluginInput } from "@opencode-ai/plugin"
import { clearSessionModel, getParentProvider, setSessionModel } from "../../shared/session-model-state"
import { TaskRunStore } from "../running-jobs/task-run-store"
import { RUN_ADOPTION_START_DELAY_MS } from "./constants"
import { BackgroundManager } from "./manager"
import { TaskRecoveryStore } from "./task-recovery-store"

const PARK = {
  at: 1_800_000_000_000,
  state: "paused",
  mode: "soft",
  source: { kind: "api", client: "no_routable_account" },
  reason: "No routable ChatGPT account: every seat is spent",
  error: { model: { providerID: "openai", modelID: "gpt-6.2-sol" } },
}

test("#given a recorded run whose owner died while its child is parked #when an owner starts #then it tracks the child without prompting it and announces the park", async () => {
  const home = mkdtempSync(join(tmpdir(), "omo-manager-adoption-"))
  const previous = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = home
  const parent = "ses_parent"
  const child = "ses_child"
  const dead = { owner: { id: crypto.randomUUID(), hostname: hostname(), port: 9 }, ownerProcess: { pid: 999_999_999, start: "gone" } }
  const prompts: string[] = []
  const client = {
    session: {
      status: async () => ({ data: { [child]: { type: "idle", paused: PARK } } }),
      get: async ({ path }: { path: { id: string } }) => ({
        data: path.id === child ? { id: child, parentID: parent, directory: home, title: "Recorded child", metadata: { pause: PARK } } : { id: path.id, time: {} },
      }),
      messages: async () => ({ data: [] }),
      todo: async () => ({ data: [] }),
      prompt: async ({ path }: { path: { id: string } }) => { prompts.push(path.id); return {} },
      promptAsync: async ({ path }: { path: { id: string } }) => { prompts.push(path.id); return {} },
      abort: async () => ({}),
    },
  }
  const pluginContext: PluginInput = {
    project: { id: "adoption", worktree: home, time: { created: 1 } },
    directory: home,
    worktree: home,
    serverUrl: new URL("http://localhost:4096"),
    $: {} as PluginInput["$"],
    client: client as unknown as PluginInput["client"],
  }
  try {
    const runId = crypto.randomUUID()
    new TaskRunStore().write({ version: 1, runId, parentSessionId: parent, taskId: "bg_recorded", childSessionId: child, directory: home,
      description: "Recorded child", agent: "explore", startedAt: Date.now() - 60_000, wake: "each", adoptAtStart: true, ...dead })
    const owners = new TaskRecoveryStore()
    await owners.locked(child, async () => owners.write({ version: 1, sessionId: child, taskId: "bg_recorded", parentSessionId: parent,
      agent: "explore", cwd: home, generation: crypto.randomUUID(), tools: {}, ...dead }))

    const manager = new BackgroundManager({ pluginContext, enableParentSessionNotifications: true })
    const wakes: string[] = []
    manager["queuePendingParentWake"] = (_parent: string, notification: string) => { wakes.push(notification) }

    // when
    await manager["taskRunRecovery"].startup(parent)
    await manager["pollRunningTasks"].call(manager)
    const task = manager.getTask("bg_recorded")
    const parentBefore = getParentProvider(child)
    setSessionModel(parent, { providerID: "openai-prioritized", modelID: "gpt-6.2-sol" })
    const parentAfter = getParentProvider(child)
    await manager.shutdown()

    // then
    expect(task).toMatchObject({ id: "bg_recorded", sessionId: child, parentSessionId: parent, runId, status: "running" })
    // Its fallbacks follow its parent again as soon as that one runs here.
    expect([parentBefore, parentAfter]).toEqual([undefined, "openai-prioritized"])
    // It runs already, so it is not queued for a concurrency slot, and its end releases none.
    expect(task?.concurrencyKey).toBeUndefined()
    expect(prompts).toEqual([])
    expect(wakes).toHaveLength(1)
    expect(wakes[0]).toContain("[BACKGROUND TASK PAUSED]")
    expect(wakes[0]).toContain("bg_recorded")
    expect(new TaskRunStore().read(parent, runId)?.terminal).toBeUndefined()
  } finally {
    clearSessionModel(parent)
    clearSessionModel(child)
    if (previous === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

/** Starts a manager in a process opened with `args`, runs its adoption timer and waits for the pass that starts, if any. */
async function startOwner(pluginContext: PluginInput, args: string[]) {
  const argv = process.argv
  const real = globalThis.setTimeout
  const due: (() => void)[] = []
  const timers = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms !== RUN_ADOPTION_START_DELAY_MS) return real(callback, ms, ...rest)
    due.push(callback)
    return { unref() { return this }, [Symbol.toPrimitive]: () => 0 }
  }) as unknown as typeof setTimeout)
  process.argv = ["opencode", ...args]
  try {
    const manager = new BackgroundManager({ pluginContext, enableParentSessionNotifications: true })
    const recovery = manager["taskRunRecovery"]
    const startup = spyOn(recovery, "startup")
    for (const callback of due.splice(0)) callback()
    await Promise.all(startup.mock.results.map(({ value }) => value))
    await manager.shutdown()
  } finally {
    process.argv = argv
    timers.mockRestore()
  }
}

test.each([
  ["opened on one session", ["-s", "ses_opened"], ["ses_opened"]],
  ["opened on no session", [], []],
])("an owner %s recovers that session's runs only, and reads no other session's history", async (_name, args, recovered) => {
  const home = mkdtempSync(join(tmpdir(), "omo-manager-start-"))
  const previous = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = home
  const read: string[] = []
  const pluginContext = { directory: home, worktree: home, serverUrl: new URL("http://localhost:4096"), client: { session: {
    status: async () => ({ data: {} }),
    get: async ({ path }: { path: { id: string } }) => ({ data: { id: path.id, time: {} } }),
    messages: async ({ path }: { path: { id: string } }) => { read.push(path.id); return { data: [] } },
    promptAsync: async () => ({ data: {} }),
    abort: async () => ({}),
  } } } as unknown as PluginInput
  try {
    const store = new TaskRunStore()
    const records = ["ses_opened", "ses_other"].map((parentSessionId) => ({ version: 1 as const, runId: crypto.randomUUID(), parentSessionId,
      taskId: `bg_${parentSessionId}`, childSessionId: `${parentSessionId}_child`, directory: home, description: "Recorded child", agent: "explore",
      startedAt: Date.now() - 60_000, adoptAtStart: true as const,
      owner: { id: crypto.randomUUID(), hostname: hostname(), port: 9 }, ownerProcess: { pid: 999_999_999, start: "gone" } }))
    for (const record of records) store.write(record)

    await startOwner(pluginContext, args)

    const claimed = records.filter((record) => store.read(record.parentSessionId, record.runId)?.owner.id !== record.owner.id)
    expect(claimed.map(({ parentSessionId }) => parentSessionId)).toEqual(recovered)
    expect([...new Set(read)]).toEqual(recovered)
  } finally {
    if (previous === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})
