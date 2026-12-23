import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { createChildResubmitter } from "./child-resubmission"
import { TaskRecoveryStore } from "./task-recovery-store"
import type { BackgroundTask } from "./types"

async function inScratchHome(run: (home: string) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), "omo-resubmit-"))
  const previous = { XDG_DATA_HOME: process.env.XDG_DATA_HOME, VIBETERM_MACHINE_ID: process.env.VIBETERM_MACHINE_ID }
  process.env.XDG_DATA_HOME = home
  process.env.VIBETERM_MACHINE_ID = "fixture-owner"
  try {
    await run(home)
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(home, { recursive: true, force: true })
  }
}

test("a task this owner no longer tracks, as after an owner restart, is found from its durable record", () => inScratchHome(async (home) => {
  const store = new TaskRecoveryStore()
  for (const [taskId, sessionId] of [["bg_task", "ses_child"], ["bg_other", "ses_other"]] as const)
    await store.locked(sessionId, async () => store.write({
      version: 1, sessionId, parentSessionId: "ses_parent", taskId, agent: "general", cwd: home, tools: {},
      generation: crypto.randomUUID(), owner: { id: crypto.randomUUID(), hostname: "localhost", port: 1234 },
    }))
  writeFileSync(join(store.root, `${"f".repeat(64)}.json`), "{ torn write")
  const resubmit = createChildResubmitter(unsafeTestValue({}))
  expect(resubmit.recorded("bg_task")).toEqual({ id: "bg_task", sessionId: "ses_child", parentSessionId: "ses_parent", cwd: home })
  expect(resubmit.recorded("bg_missing")).toBeUndefined()
}))

test("only the parent can retry, and a lost POST reply reuses the persisted operation after the park clears", () => inScratchHome(async (home) => {
  {
    const store = new TaskRecoveryStore()
    const child = "ses_child"
    const parent = "ses_parent"
    const task = unsafeTestValue<BackgroundTask>({ id: "bg_task", sessionId: child, parentSessionId: parent })
    await store.locked(child, async () => store.write({
      version: 1, sessionId: child, parentSessionId: parent, taskId: task.id, agent: "general", cwd: home, tools: {},
      generation: crypto.randomUUID(), owner: { id: crypto.randomUUID(), hostname: "localhost", port: 1234 },
    }))
    const pause = { at: 1, state: "paused", source: { kind: "api", client: "no_routable_account" },
      error: { resubmissionEvidence: { kind: "provider-refusal", retryUserID: "msg_original", refusedAssistantID: "msg_refused" } } }
    let parked = true
    let sourceChanged = false
    let history = ["msg_ffffffffff00ZZZZZZZZZZZZZZ"]
    let growHistory = false
    const posts: { operationID: string; messageID: string; agent: string }[] = []
    const resubmit = createChildResubmitter(unsafeTestValue({
      _client: {
        get: async () => ({ data: { version: 1, supported: true } }),
        post: async ({ body }: { body: { messageID: string; operationID: string; selection: { agent: string } } }) => {
          expect(store.read(child)?.resubmission?.request.messageID).toBe(body.messageID)
          expect(store.read(child)?.resubmission?.request.operationID).toBe(body.operationID)
          posts.push({ operationID: body.operationID, messageID: body.messageID, agent: body.selection.agent })
          if (growHistory) {
            growHistory = false
            expect(body.messageID > history[0]).toBe(true)
            history = ["msg_ffffffffff80ZZZZZZZZZZZZZZ"]
            return { response: { status: 200 }, data: { kind: "refused", code: "conflict" } }
          }
          if (sourceChanged) {
            sourceChanged = false
            return { response: { status: 200 }, data: { kind: "refused", code: "source-changed" } }
          }
          if (posts.length === 1) {
            parked = false
            return { response: { status: 502 } }
          }
          return { response: { status: 200 }, data: { kind: "accepted", messageID: body.messageID, dispatch: "claimed" } }
        },
      },
      session: {
        messages: async () => ({ data: history.map((id) => ({ info: { id } })) }),
        message: async () => ({ data: { info: { role: "user", id: "msg_original", agent: "Explore - Exact Stored Name", resubmittedFrom: null } } }),
        status: async () => ({ data: parked ? { [child]: { paused: pause } } : {} }),
        get: async () => ({ data: { parentID: parent, metadata: {
          vibeterm: { lastExecution: { machineId: "fixture-owner" } }, pause: parked ? pause : undefined,
        } } }),
      },
    }))
    const selection = { provider: "openai", model: "next-model" }
    expect(await resubmit(task, selection, "ses_stranger")).toContain("unverified")
    expect(posts).toHaveLength(0)
    expect(await resubmit(task, selection, parent)).toContain("uncertain")
    expect(await resubmit(task, { ...selection, model: "other-model" }, parent)).toContain("uncertain")
    expect(posts).toHaveLength(1)
    expect(await resubmit(task, selection, parent)).toContain("accepted (claimed)")
    expect(posts).toHaveLength(2)
    expect(posts[0]?.agent).toBe("Explore - Exact Stored Name")
    expect(posts[1]).toEqual(posts[0])
    expect(store.read(child)?.resubmission?.outcome).toBe("accepted")
    expect(await resubmit(task, selection, parent)).toContain("accepted (claimed)")
    expect(posts).toHaveLength(3)
    expect(posts[2]).toEqual(posts[0])
    expect(await resubmit(task, { ...selection, model: "other-model" }, parent)).toContain("Resubmission refused (stale)")
    expect(posts).toHaveLength(3)
    const admitted = posts[0]
    if (!admitted) throw new Error("Expected an admitted request")
    parked = true
    pause.at++
    pause.source.client = "parked-child-recovery"
    Object.assign(pause.error.resubmissionEvidence, { kind: "source-changed", retryUserID: admitted.messageID })
    sourceChanged = true
    const closed = await resubmit(task, selection, parent)
    expect(closed).toContain("original prompt changed")
    expect(closed).toContain("nothing was sent")
    expect(closed).not.toContain("uncertain")
    expect(posts[3]).toEqual(posts[0])
    expect(store.read(child)?.resubmission).toBeUndefined()
    pause.error.resubmissionEvidence.kind = "orphan-no-output"
    expect(await resubmit(task, selection, parent)).toContain("Cancel the task and relaunch it")
    Reflect.deleteProperty(pause.error.resubmissionEvidence, "kind")
    expect(await resubmit(task, selection, parent)).toContain("Cancel the task and relaunch it")
    const evidence = pause.error
    Reflect.deleteProperty(pause, "error")
    Object.assign(pause, { recovery: "outcome-unknown" })
    const unknown = await resubmit(task, selection, parent)
    expect(unknown).toContain("may already have run")
    expect(unknown).toContain("Cancel the task and relaunch it")
    expect(posts).toHaveLength(4)
    Object.assign(pause, { error: evidence, recovery: "never-dispatched" })
    Object.assign(pause.error.resubmissionEvidence, { kind: "never-dispatched", retryUserID: "msg_original" })
    expect(await resubmit(task, selection, parent)).toContain("accepted (claimed)")
    expect(posts).toHaveLength(5)
    expect(posts[4]?.operationID).not.toBe(posts[0]?.operationID)
    pause.at++
    Object.assign(pause, { recovery: "source-changed" })
    Object.assign(pause.error.resubmissionEvidence, { kind: "source-changed" })
    growHistory = true
    expect(await resubmit(task, selection, parent)).toContain("accepted (claimed)")
    expect(posts).toHaveLength(7)
    expect(posts[5]?.operationID).not.toBe(posts[4]?.operationID)
    expect(posts[5]?.messageID).not.toBe(posts[4]?.messageID)
    expect(posts[6]?.operationID).not.toBe(posts[5]?.operationID)
    expect(posts[6]?.messageID).toMatch(/^msg_[0-9a-f]{12}[A-Za-z0-9]{14}$/)
    expect((posts[6]?.messageID ?? "") > history[0]).toBe(true)
  }
}))

test("a child held by a person's or its parent's pause is refused saying so, and nothing is sent", () => inScratchHome(async (home) => {
  const child = "ses_child"
  const parent = "ses_parent"
  const store = new TaskRecoveryStore()
  await store.locked(child, async () => store.write({
    version: 1, sessionId: child, parentSessionId: parent, taskId: "bg_task", agent: "general", cwd: home, tools: {},
    generation: crypto.randomUUID(), owner: { id: crypto.randomUUID(), hostname: "localhost", port: 1234 },
  }))
  const task = unsafeTestValue<BackgroundTask>({ id: "bg_task", sessionId: child, parentSessionId: parent })
  const evidence = { resubmissionEvidence: { kind: "first-step-no-effects", retryUserID: "msg_original", refusedAssistantID: "msg_refused" } }
  const pauses = {
    user: { at: 1, state: "paused", source: { kind: "tui" }, error: evidence },
    parentTool: { at: 1, state: "paused", source: { kind: "tool", sessionID: parent, tool: "session_pause" } },
    inherited: { at: 1, state: "paused", source: { kind: "tui" }, root: "ses_grandparent" },
    portal: { at: 1, state: "paused", source: { kind: "api", client: "portal" } },
    inheritedPortal: { at: 1, state: "paused", source: { kind: "api", client: "portal" }, root: parent },
    inheritedParentTool: { at: 1, state: "paused", source: { kind: "tool", sessionID: parent }, root: parent },
    otherSession: { at: 1, state: "paused", source: { kind: "tool", sessionID: "ses_someone_else" } },
    startQueue: { at: 1, state: "paused", source: { kind: "tool", tool: "vibeterm_spawn_session", client: "vibeterm.start-queue" } },
    parentTransfer: { at: 1, state: "paused", source: { kind: "tool", sessionID: parent, tool: "vibeterm_pause_turn", client: "vibeterm.transfer:job_1" } },
    apiWithoutClient: { at: 1, state: "paused", source: { kind: "api" } },
  }
  const replies: Record<string, string> = {}
  let posts = 0
  for (const [name, pause] of Object.entries(pauses)) {
    const resubmit = createChildResubmitter(unsafeTestValue({
      _client: {
        get: async () => ({ data: { version: 1, supported: true } }),
        post: async () => {
          posts++
          return { response: { status: 200 }, data: { kind: "refused", code: "stale" } }
        },
      },
      session: {
        status: async () => ({ data: { [child]: { paused: pause } } }),
        get: async () => ({ data: { parentID: parent, metadata: { vibeterm: { lastExecution: { machineId: "fixture-owner" } }, pause } } }),
      },
    }))
    replies[name] = await resubmit(task, { provider: "openai", model: "next-model" }, parent)
  }

  expect(posts).toBe(0)
  for (const name of ["user", "inherited", "portal", "inheritedPortal"]) {
    expect(replies[name]).toContain("Resubmission refused (user-paused)")
    // A person's pause is never one an agent is told to lift.
    expect(replies[name]).not.toMatch(/Unpause|lift/)
  }
  expect(replies.parentTool).toContain("Resubmission refused (parent-paused)")
  expect(replies.parentTool).toContain("Your session paused this child")
  for (const name of ["inheritedParentTool", "otherSession", "startQueue", "parentTransfer", "apiWithoutClient"]) {
    expect(replies[name]).toContain("Resubmission refused (held)")
  }
  for (const reply of Object.values(replies)) expect(reply).toContain("nothing was sent")
}))
