/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { tmpdir } from "node:os"
import type { PluginInput } from "@opencode-ai/plugin"
import { BackgroundManager } from "./manager"
import type { BackgroundTask } from "./types"

const PARK = {
  at: 1_800_000_000_000,
  state: "paused",
  mode: "soft",
  source: { kind: "api", client: "no_routable_account" },
  reason: "No routable ChatGPT account: every seat is spent",
  error: { model: { providerID: "openai", modelID: "gpt-6.2-sol" } },
}

function createPluginContext(client: object): PluginInput {
  const directory = tmpdir()
  return {
    project: { id: "test-project", worktree: directory, time: { created: Date.now() } },
    directory,
    worktree: directory,
    serverUrl: new URL("http://localhost:4096"),
    $: {} as PluginInput["$"],
    client: client as PluginInput["client"],
  }
}

type Wake = { readonly notification: string; readonly shouldReply: boolean }

function createManager(state: { status: Record<string, unknown>; storedPause?: () => unknown }, sessionID: string, config?: object) {
  const aborted: string[] = []
  const client = {
    session: {
      status: async () => ({ data: { [sessionID]: state.status } }),
      get: async () => ({ data: { id: sessionID, metadata: { pause: state.storedPause?.() } } }),
      prompt: async () => ({}),
      promptAsync: async () => ({}),
      abort: async () => {
        aborted.push(sessionID)
        return {}
      },
      todo: async () => ({ data: [] }),
      messages: async () => ({ data: [] }),
    },
  }
  const manager = new BackgroundManager({
    pluginContext: createPluginContext(client),
    config: config as never,
    enableParentSessionNotifications: true,
  })
  const wakes: Wake[] = []
  manager["queuePendingParentWake"] = (_parent: string, notification: string, _context: unknown, shouldReply: boolean) => {
    wakes.push({ notification, shouldReply })
  }
  return { manager, wakes, aborted }
}

function createRunningTask(sessionId: string, over: Partial<BackgroundTask> = {}): BackgroundTask {
  return {
    id: `bg_test_${sessionId}`,
    sessionId,
    parentSessionId: "parent-session",
    parentMessageId: "parent-msg",
    description: "test task",
    prompt: "test",
    agent: "explore",
    status: "running",
    startedAt: new Date(),
    progress: { toolCalls: 0, lastUpdate: new Date() },
    ...over,
  }
}

async function poll(manager: BackgroundManager, times = 1): Promise<void> {
  for (let index = 0; index < times; index++) await manager["pollRunningTasks"].call(manager)
}

describe("BackgroundManager polling a child session that is paused", () => {
  test("#given a child parked on a spent pool #when polled #then the parent is woken once with why, and told once when it runs again", async () => {
    // given
    const state = { status: { type: "idle", paused: PARK } as Record<string, unknown> }
    const { manager, wakes } = createManager(state, "ses-parked")
    const task = createRunningTask("ses-parked")
    manager["tasks"].set(task.id, task)

    // when
    await poll(manager, 3)

    // then
    expect(wakes).toHaveLength(1)
    expect(wakes[0]?.shouldReply).toBe(true)
    expect(wakes[0]?.notification).toContain("[BACKGROUND TASK PAUSED]")
    expect(wakes[0]?.notification).toContain("Meridian, which has no account that can serve openai/gpt-6.2-sol")
    expect(wakes[0]?.notification).toContain("No routable ChatGPT account: every seat is spent")
    expect(task.status).toBe("running")

    // when it is unpaused and works again
    const before = task.progress?.lastUpdate.getTime() ?? 0
    state.status = { type: "busy" }
    await poll(manager, 2)
    await manager.shutdown()

    // then
    expect(wakes.map((wake) => [wake.notification.split("\n")[1], wake.shouldReply])).toEqual([
      ["[BACKGROUND TASK PAUSED]", true],
      ["[BACKGROUND TASK RESUMED]", false],
    ])
    expect(task.status).toBe("running")
    expect(task.progress?.lastUpdate.getTime() ?? 0).toBeGreaterThanOrEqual(before)
  })

  test("#given a parked child with no progress for hours #when polled #then the inactivity timeout leaves it alone", async () => {
    // given
    const longAgo = new Date(Date.now() - 3 * 3_600_000)
    const config = { staleTimeoutMs: 60_000, messageStalenessTimeoutMs: 60_000 }
    const parked = createManager({ status: { type: "idle", paused: PARK } }, "ses-old-park", config)
    const parkedTask = createRunningTask("ses-old-park", { startedAt: longAgo, progress: { toolCalls: 1, lastUpdate: longAgo } })
    parked.manager["tasks"].set(parkedTask.id, parkedTask)
    const idle = createManager({ status: { type: "busy" } }, "ses-old-busy", config)
    const idleTask = createRunningTask("ses-old-busy", { startedAt: longAgo, progress: { toolCalls: 1, lastUpdate: longAgo } })
    idle.manager["tasks"].set(idleTask.id, idleTask)

    // when
    await poll(parked.manager)
    await poll(idle.manager)
    await parked.manager.shutdown()
    await idle.manager.shutdown()

    // then
    expect(parkedTask.status).toBe("running")
    expect(idleTask.status).not.toBe("running")
  })

  test("#given a task launched with wake none #when its child parks #then the notice waits for the parent's next turn", async () => {
    // given
    const { manager, wakes } = createManager({ status: { type: "idle", paused: PARK } }, "ses-quiet")
    manager["tasks"].set("bg_quiet", createRunningTask("ses-quiet", { id: "bg_quiet", wake: "none" }))

    // when
    await poll(manager)
    await manager.shutdown()

    // then
    expect(wakes.map((wake) => wake.shouldReply)).toEqual([false])
  })

  test("#given a pause still draining its step #when polled #then nothing is told until it stops", async () => {
    // given
    const state = { status: { type: "busy", paused: { ...PARK, state: "pending" } } as Record<string, unknown> }
    const { manager, wakes } = createManager(state, "ses-draining")
    manager["tasks"].set("bg_draining", createRunningTask("ses-draining", { id: "bg_draining" }))

    // when
    await poll(manager)
    const whileDraining = wakes.length
    state.status = { type: "idle", paused: PARK }
    await poll(manager)
    await manager.shutdown()

    // then
    expect(whileDraining).toBe(0)
    expect(wakes).toHaveLength(1)
  })

  test("#given a park #when polled #then a resubmit is offered only while its stored pause carries the evidence for one", async () => {
    // given
    const evidence = { retryUserID: "msg_retry", refusedAssistantID: "msg_refused" }
    const withEvidence = { ...PARK, error: { ...PARK.error, resubmissionEvidence: evidence } }
    const stored: Record<string, () => unknown> = {
      "first-step": () => withEvidence,
      "later-step": () => PARK,
      "newer-pause": () => ({ ...withEvidence, at: PARK.at + 1 }),
      unreadable: () => { throw new Error("session.get failed") },
    }
    const notices: Record<string, string | undefined> = {}
    for (const [name, storedPause] of Object.entries(stored)) {
      const { manager, wakes } = createManager({ status: { type: "idle", paused: PARK }, storedPause }, `ses-${name}`)
      manager["tasks"].set(`bg_${name}`, createRunningTask(`ses-${name}`, { id: `bg_${name}` }))
      // when
      await poll(manager)
      await manager.shutdown()
      notices[name] = wakes[0]?.notification
    }

    // then
    for (const notice of Object.values(notices)) expect(notice).toContain("It unpauses on its own once that pool can route again.")
    expect(notices["first-step"]).toContain("resubmit: { provider, model, variant? }")
    for (const name of ["later-step", "newer-pause", "unreadable"]) expect(notices[name]).not.toContain("resubmit:")
  })

  test("#given a recovery pause #when polled #then the notice says whether to resubmit or to cancel and relaunch", async () => {
    // given
    const source = { kind: "api", client: "parked-child-recovery" }
    // The pause as session.status() reports it: a resendable recovery keeps its refusal record, minus the engine-only evidence.
    const pauses = {
      "never-dispatched": { ...PARK, source, recovery: "never-dispatched" },
      "outcome-unknown": { ...PARK, source, recovery: "outcome-unknown", error: undefined },
      "no-evidence": { ...PARK, source, recovery: "never-dispatched", error: undefined },
    }
    const notices: Record<string, string | undefined> = {}
    for (const [name, paused] of Object.entries(pauses)) {
      const { manager, wakes } = createManager({ status: { type: "idle", paused } }, `ses-${name}`)
      manager["tasks"].set(`bg_${name}`, createRunningTask(`ses-${name}`, { id: `bg_${name}` }))
      // when
      await poll(manager)
      await manager.shutdown()
      notices[name] = wakes[0]?.notification
    }

    // then
    expect(notices["never-dispatched"]).toContain("resubmit: { provider, model, variant? }")
    expect(notices["never-dispatched"]).toContain("for a route other than openai/gpt-6.2-sol")
    expect(notices["never-dispatched"]).not.toContain("relaunch")
    expect(notices["outcome-unknown"]).toContain("may already have run")
    expect(notices["outcome-unknown"]).toContain("cancel it with background_cancel and relaunch it")
    expect(notices["outcome-unknown"]).not.toContain("resubmit:")
    expect(notices["no-evidence"]).toContain("cancel it with background_cancel and relaunch it")
    expect(notices["no-evidence"]).not.toContain("resubmit:")
  })
})
