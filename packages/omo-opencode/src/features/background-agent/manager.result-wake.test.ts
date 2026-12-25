import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import type { PluginInput } from "@opencode-ai/plugin"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { releaseAllPromptAsyncReservationsForTesting } from "../../shared/prompt-async-gate"
import { BackgroundManager } from "./manager"
import type { BackgroundTask } from "./types"

type Part = { readonly type: string; readonly text?: string; readonly metadata?: Record<string, unknown> }
type Prompt = { readonly noReply: boolean; readonly text: string }

const disposals: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const dispose of disposals.splice(0)) await dispose()
  releaseAllPromptAsyncReservationsForTesting()
})

function rig() {
  const directory = mkdtempSync(join(tmpdir(), "omo-result-wake-"))
  const parent = `ses_parent_${basename(directory)}`
  const messages: Array<{ info: { id: string; sessionID: string; role: string; time: { created: number } }; parts: Part[] }> = []
  const prompts: Prompt[] = []
  const active = new Set<string>()
  const changed: string[] = []
  // Runs while a wake reads the parent's route, after its reply was decided and before its prompt is sent.
  let beforeSend: (() => void) | undefined
  let watching = false
  const manager: BackgroundManager = new BackgroundManager({
    onBackgroundItemsChanged: (sessionID) => changed.push(sessionID),
    pluginContext: unsafeTestValue<PluginInput>({
      directory,
      client: { session: {
        get: async ({ path }: { path: { id: string } }) => {
          if (watching && path.id === parent) beforeSend?.()
          return { data: { id: path.id, directory } }
        },
        status: async () => ({ data: Object.fromEntries([...active].map((id) => [id, { type: "busy" }])) }),
        messages: async ({ path }: { path: { id: string } }) => ({ data: path.id === parent ? [...messages] : [] }),
        todo: async () => ({ data: [] }),
        abort: async () => ({ data: true }),
        promptAsync: async ({ body }: { body: { noReply?: boolean; parts: Part[] } }) => {
          const id = `msg_${messages.length + 1}`
          prompts.push({ noReply: body.noReply === true, text: body.parts.map((part) => part.text ?? "").join("\n") })
          const parts = body.parts.map((part, index) => ({ ...part, id: `prt_${id}_${index}` }))
          messages.push({ info: { id, sessionID: parent, role: "user", time: { created: Date.now() } }, parts })
          for (const part of parts) {
            manager.handleEvent({ type: "message.part.updated", properties: { sessionID: parent, part: { ...part, sessionID: parent, messageID: id } } })
          }
          return { data: {} }
        },
      } },
    }),
  })
  disposals.push(async () => {
    await manager.shutdown()
    rmSync(directory, { recursive: true, force: true })
  })
  const task = (id: string, options: Partial<BackgroundTask> = {}): BackgroundTask => {
    const created: BackgroundTask = { id, runId: crypto.randomUUID(), sessionId: `ses_${id}_${basename(directory)}`, parentSessionId: parent,
      parentMessageId: "msg_0", description: `job ${id}`, prompt: "work", agent: "explore", status: "running", startedAt: new Date(1_000), ...options }
    manager["addTask"](created)
    active.add(created.sessionId ?? "")
    return created
  }
  const end = async (ended: BackgroundTask, how: "complete" | "fail" = "complete") => {
    active.delete(ended.sessionId ?? "")
    if (how === "complete") await manager["tryCompleteTask"](ended, "test")
    else await manager["failCrashedTask"](ended, "crashed")
    await manager["notificationQueueByParent"].get(parent)
  }
  return {
    parent, manager, prompts, active, changed, task, end,
    flush: () => manager["flushPendingParentWake"](parent),
    list: () => manager.listBackgroundItems(parent),
    set: (id: string, wake: "turn" | "queue") => manager.setResultWake(parent, id, wake),
    step: (id: string) => manager.handleEvent({ type: "message.updated", properties: { sessionID: parent, info: { id, sessionID: parent, role: "assistant" } } }),
    whileSending: (run: () => void) => {
      watching = true
      beforeSend = () => { beforeSend = undefined; run() }
    },
  }
}

describe("BackgroundManager result wake", () => {
  test("lists running tasks with what their result will do", () => {
    const r = rig()
    r.task("bg_default")
    r.task("bg_none", { wake: "none" })
    r.task("bg_paused", { pausedAt: 5, pauseReason: "no account left" })
    r.task("bg_elsewhere", { parentSessionId: "ses_other" })

    expect(r.list()).toEqual([
      { id: "bg_default", tool: "task", title: "explore: job bg_default", startedAt: 1_000, status: "running", wake: "turn" },
      { id: "bg_none", tool: "task", title: "explore: job bg_none", startedAt: 1_000, status: "running", wake: "queue", failureStartsTurn: true },
      { id: "bg_paused", tool: "task", title: "explore: job bg_paused", startedAt: 1_000, status: "paused", note: "no account left", wake: "turn" },
    ])
    expect(r.set("bg_elsewhere", "queue")).toBeUndefined()
  })

  test.each(["complete", "fail"] as const)("a queued task that ends (%s) starts no turn, and its result is stored and followed until it is read", async (how) => {
    const r = rig()
    const task = r.task("bg_1")
    expect(r.set("bg_1", "queue")).toEqual({ wake: "queue", late: false })
    expect(r.list()).toMatchObject([{ wake: "queue" }])
    expect(r.list()[0]).not.toHaveProperty("failureStartsTurn")

    await r.end(task, how)
    expect(r.list()).toMatchObject([{ id: "bg_1", status: how === "complete" ? "completed" : "failed", wake: "queue" }])
    await r.flush()

    expect(r.prompts.map(({ noReply }) => noReply)).toEqual([true])
    expect(r.prompts[0]?.text).toContain("bg_1")
    expect(r.list()).toMatchObject([{ id: "bg_1", wake: "queue", resultMessageID: "msg_1" }])
    r.step("msg_2")
    expect(r.list()).toEqual([])
  })

  test("a failing task the agent launched with wake none still starts a turn", async () => {
    const r = rig()
    await r.end(r.task("bg_1", { wake: "none" }), "fail")
    await r.flush()
    expect(r.prompts.map(({ noReply }) => noReply)).toEqual([false])
  })

  test("a task launched with wake none starts a turn once a person asks for it", async () => {
    const r = rig()
    const task = r.task("bg_1", { wake: "none" })
    expect(r.set("bg_1", "turn")).toEqual({ wake: "turn", late: false })
    await r.end(task)
    await r.flush()
    expect(r.prompts.map(({ noReply }) => noReply)).toEqual([false])
  })

  test("a switch while the notice waits in the queue counts, both ways", async () => {
    const r = rig()
    await r.end(r.task("bg_1"))
    expect(r.set("bg_1", "queue")).toEqual({ wake: "queue", late: false })
    expect(r.set("bg_1", "turn")).toEqual({ wake: "turn", late: false })
    expect(r.set("bg_1", "queue")).toEqual({ wake: "queue", late: false })
    await r.flush()
    expect(r.prompts.map(({ noReply }) => noReply)).toEqual([true])
  })

  test("a switch while the wake is on its way to the session prevents the turn and keeps the result", async () => {
    const r = rig()
    await r.end(r.task("bg_1"))
    let answer: ReturnType<typeof r.set>
    r.whileSending(() => { answer = r.set("bg_1", "queue") })
    await r.flush()
    expect(answer).toEqual({ wake: "queue", late: false })
    await r.flush()
    expect(r.prompts.map(({ noReply }) => noReply)).toEqual([true])
    expect(r.list()).toMatchObject([{ wake: "queue", resultMessageID: "msg_1" }])
  })

  test("a switch after the prompt was sent is late and answers what happened", async () => {
    const r = rig()
    await r.end(r.task("bg_1"))
    await r.flush()
    expect(r.prompts.map(({ noReply }) => noReply)).toEqual([false])
    expect(r.set("bg_1", "queue")).toEqual({ wake: "turn", late: true })
  })

  test("a sibling whose result is queued does not hold back the turn of the others", async () => {
    const r = rig()
    const first = r.task("bg_1")
    r.task("bg_2")
    r.set("bg_2", "queue")
    await r.end(first)
    await r.flush()
    expect(r.prompts.map(({ noReply }) => noReply)).toEqual([false])
  })

  test("a sibling that will start a turn still takes the others along", async () => {
    const r = rig()
    const first = r.task("bg_1")
    const second = r.task("bg_2")
    await r.end(first)
    expect(r.list().find(({ id }) => id === "bg_1")).toMatchObject({ status: "completed", wake: "queue" })
    await r.end(second)
    await r.flush()
    expect(r.prompts.map(({ noReply }) => noReply)).toEqual([false])
  })

  test("a fan-out group reports as one, so a switch of one member is the group's", async () => {
    const r = rig()
    r.manager.registerTaskGroup("grp_1", { size: 2, parentSessionId: r.parent })
    const first = r.task("bg_1", { groupId: "grp_1" })
    const second = r.task("bg_2", { groupId: "grp_1" })
    await r.end(first)
    expect(r.set("bg_2", "queue")).toEqual({ wake: "queue", late: false })
    expect(r.list().map(({ id, wake }) => [id, wake])).toEqual([["bg_2", "queue"], ["bg_1", "queue"]])
    await r.end(second)
    await r.flush()
    expect(r.prompts.map(({ noReply }) => noReply)).toEqual([true])
    expect(r.list().map(({ resultMessageID }) => resultMessageID)).toEqual(["msg_1", "msg_1"])
  })

  test("a cancel whose tool call reports it leaves no row", async () => {
    const r = rig()
    r.task("bg_1")
    await r.manager.cancelTask("bg_1", { source: "background_cancel", skipNotification: true })
    expect(r.list()).toEqual([])
    expect(r.changed).toContain(r.parent)
  })
})
