import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { MODEL_PROVIDERS } from "../../config/schema/provider-models"
import { isRetryableModelError } from "../../shared/model-error-classifier"
import { createChildResubmitter } from "./child-resubmission"
import { afterRefusal } from "./child-resubmission-contract"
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
  expect(resubmit.recorded("bg_task")).toEqual({ id: "bg_task", sessionId: "ses_child", parentSessionId: "ses_parent", cwd: home, untracked: true })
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

/** A resubmitter over one parked child, `ses_child` of `ses_parent`, whose engine gives `replies` in turn, then the last again. */
async function parkedChild(home: string, input: { client?: string; evidence?: object; retryAgent?: string; supported?: boolean; replies?: object[]; pause?: object | null }) {
  const child = "ses_child"
  const parent = "ses_parent"
  const store = new TaskRecoveryStore()
  await store.locked(child, async () => store.write({
    version: 1, sessionId: child, parentSessionId: parent, taskId: "bg_task", agent: "general", cwd: home, tools: {},
    generation: crypto.randomUUID(), owner: { id: crypto.randomUUID(), hostname: "localhost", port: 1234 },
  }))
  const park = { at: 1, state: "paused", source: { kind: "api", client: input.client ?? "no_routable_account" }, error: { resubmissionEvidence: input.evidence } }
  const pause = input.pause === undefined ? park : (input.pause ?? undefined)
  const replies = [...(input.replies ?? [])]
  let posts = 0
  const resubmit = createChildResubmitter(unsafeTestValue({
    _client: {
      get: async () => ({ data: { version: 1, supported: input.supported ?? true } }),
      post: async () => {
        posts++
        return replies.length > 1 ? replies.shift() : replies[0]
      },
    },
    session: {
      messages: async () => ({ data: [{ info: { id: "msg_ffffffffff00ZZZZZZZZZZZZZZ" } }] }),
      message: async ({ path }: { path: { messageID: string } }) => ({ data: { info: { role: "user", id: path.messageID,
        agent: path.messageID === "msg_retry" ? (input.retryAgent ?? "general") : "general",
        resubmittedFrom: path.messageID === "msg_retry" ? "msg_original" : null } } }),
      status: async () => ({ data: pause ? { [child]: { paused: pause } } : { [child]: { type: "busy" } } }),
      get: async () => ({ data: { parentID: parent, metadata: { vibeterm: { lastExecution: { machineId: "fixture-owner" } }, pause } } }),
    },
  }))
  const task = unsafeTestValue<BackgroundTask>({ id: "bg_task", sessionId: child, parentSessionId: parent })
  const selection = { provider: "openai", model: "next-model" }
  return {
    ask: (caller = parent) => resubmit(task, selection, caller),
    askUntracked: () => resubmit(resubmit.recorded(task.id) ?? task, selection, parent),
    posts: () => posts,
  }
}

const EVIDENCE = { kind: "first-step-no-effects", retryUserID: "msg_retry", refusedAssistantID: "msg_refused" }
const CANCEL = `background_cancel(taskId="bg_task")`
const refusedReply = (code: string) => ({ response: { status: 200 }, data: { kind: "refused", code } })

test.each([
  ["unsafe", "no stored evidence", {}],
  ["unsafe", "the engine's own check", { evidence: EVIDENCE, replies: [refusedReply("unsafe")] }],
  ["agent-change", "messages that name two agents", { evidence: EVIDENCE, retryAgent: "explore" }],
] as const)("a parked child refused as %s for %s tells its parent how to relaunch it on another provider, in words no retry matches", (code, _why, input) =>
  inScratchHome(async (home) => {
    const { ask } = await parkedChild(home, { ...input, replies: "replies" in input ? [...input.replies] : [] })
    const reply = await ask()
    expect(reply).toContain(`Resubmission refused (${code})`)
    expect(reply).toContain(CANCEL)
    // The new child first: its call can be refused, and then this one has to be left alone.
    for (const provider of MODEL_PROVIDERS) expect(reply.split(CANCEL)[0]).toContain(`provider="${provider}"`)
    expect(isRetryableModelError({ message: reply })).toBe(false)
    expect(await ask("ses_stranger")).not.toContain(CANCEL)
  }))

test("a parked child known only from its record, which background_cancel cannot stop, is refused without the advice to cancel it", () => inScratchHome(async (home) => {
  const { askUntracked } = await parkedChild(home, {})
  const reply = await askUntracked()
  expect(reply).toContain("Resubmission refused (unsafe)")
  expect(reply).not.toContain("background_cancel")
  expect(reply).not.toContain("provider=")
}))

test.each([
  ["parked", undefined],
  ["paused by a person", { at: 1, state: "paused", source: { kind: "tui" } }],
  ["not paused at all", null],
])("an engine without resubmission never says to cancel a child, which is %s", (_name, pause) => inScratchHome(async (home) => {
  const { ask } = await parkedChild(home, { supported: false, pause })
  const reply = await ask()
  expect(reply).toContain("Resubmission refused (unsupported)")
  expect(reply).not.toContain("background_cancel")
}))

test("a recovery pause refused as unsafe is told to relaunch, but not what a park is told, since it never goes on by itself", () => inScratchHome(async (home) => {
  const recovery = { at: 1, state: "paused", source: { kind: "api", client: "parked-child-recovery" }, recovery: "never-dispatched",
    error: { resubmissionEvidence: { ...EVIDENCE, kind: "never-dispatched" } } }
  const ask = async (pause?: object) => (await parkedChild(home, { evidence: EVIDENCE, pause, replies: [refusedReply("unsafe")] })).ask()
  const parked = await ask()
  const recovered = await ask(recovery)
  for (const reply of [parked, recovered]) {
    expect(reply).toContain("Resubmission refused (unsafe)")
    expect(reply).toContain(CANCEL)
  }
  // The park's own first sentence: that it goes on by itself.
  const goesOn = afterRefusal("park", "bg_task")?.split(". ")[0] ?? ""
  expect(parked).toContain(goesOn)
  expect(recovered).not.toContain(goesOn)
}))

test("a child parked for an empty loaner tier is resubmitted like any other park", () => inScratchHome(async (home) => {
  const { ask, posts } = await parkedChild(home, { client: "loaner_tier_unavailable", evidence: EVIDENCE, replies: [refusedReply("competing-input")] })
  expect(await ask()).toContain("Resubmission refused (competing-input)")
  expect(posts()).toBe(1)
}))

test("a refusal that leaves the outcome of an earlier request open does not also say to cancel and relaunch", () => inScratchHome(async (home) => {
  const { ask, posts } = await parkedChild(home, { evidence: EVIDENCE, replies: [{ response: { status: 502 } }, refusedReply("unsafe")] })
  expect(await ask()).toContain("uncertain")
  const reply = await ask()
  expect(posts()).toBe(2)
  expect(reply).toContain("Resubmission refused (unsafe)")
  expect(reply).toContain("uncertain")
  expect(reply).not.toContain(CANCEL)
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
