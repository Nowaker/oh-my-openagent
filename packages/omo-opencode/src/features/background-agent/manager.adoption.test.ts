/// <reference types="bun-types" />

import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import type { PluginInput } from "@opencode-ai/plugin"
import { TaskRunStore } from "../running-jobs/task-run-store"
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
        data: path.id === child ? { id: child, parentID: parent, directory: home, title: "Recorded child" } : { id: path.id, time: {} },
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
    await manager["taskRunRecovery"].startup()
    await manager["pollRunningTasks"].call(manager)
    const task = manager.getTask("bg_recorded")
    await manager.shutdown()

    // then
    expect(task).toMatchObject({ id: "bg_recorded", sessionId: child, parentSessionId: parent, runId, status: "running" })
    // It runs already, so it is not queued for a concurrency slot, and its end releases none.
    expect(task?.concurrencyKey).toBeUndefined()
    expect(prompts).toEqual([])
    expect(wakes).toHaveLength(1)
    expect(wakes[0]).toContain("[BACKGROUND TASK PAUSED]")
    expect(wakes[0]).toContain("bg_recorded")
    expect(new TaskRunStore().read(parent, runId)?.terminal).toBeUndefined()
  } finally {
    if (previous === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})
