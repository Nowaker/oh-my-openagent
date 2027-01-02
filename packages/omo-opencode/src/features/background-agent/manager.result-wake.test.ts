import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import type { PluginInput } from "@opencode-ai/plugin"
import { awaitWithinTestBudget } from "../../../../../test-support/test-deadline"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { vibetermDelivery } from "../../../../../test-support/vibeterm-delivery"
import * as engineModels from "../../shared/engine-models"
import { releaseAllPromptAsyncReservationsForTesting } from "../../shared/prompt-async-gate"
import { notePersonMessage } from "../../hooks/shared/last-turn-messages"
import { clearSessionModel, setRunningModel } from "../../shared/session-model-state"
import { withRunningJobsClaim } from "../running-jobs"
import { TaskRunStore } from "../running-jobs/task-run-store"
import { ensureCurrentAttempt } from "./attempt-lifecycle"
import { BackgroundManager } from "./manager"
import type { BackgroundTask } from "./types"

type Part = { readonly type: string; readonly text?: string; readonly metadata?: Record<string, unknown>
  readonly tool?: string; readonly state?: Record<string, unknown> }
type Message = {
  readonly info: { readonly id: string; readonly sessionID: string; readonly role: string; readonly parentID?: string
    readonly time: { readonly created: number; readonly completed?: number }; readonly error?: Record<string, unknown>
    readonly finish?: string; readonly ended?: string; readonly summary?: true }
  readonly parts: Part[]
}
type Prompt = { readonly noReply: boolean; readonly text: string }

const disposals: Array<() => Promise<void> | void> = []
afterEach(async () => {
  setSystemTime()
  for (const dispose of disposals.splice(0)) await dispose()
  releaseAllPromptAsyncReservationsForTesting()
})

/** `newChildBusy` false leaves a child the manager starts idle, so that its first prompt is sent. */
function rig({ newChildBusy = true } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "omo-result-wake-"))
  const parent = `ses_parent_${basename(directory)}`
  const messages: Message[] = []
  const childMessages = new Map<string, Message[]>()
  const prompts: Prompt[] = []
  const childPrompts: unknown[] = []
  const childPrompted = Promise.withResolvers<void>()
  const active = new Set<string>()
  const pausedAt = new Map<string, number>()
  const changed: string[] = []
  // Runs while the notice's prompt is on its way.
  let beforeSend: (() => void) | undefined
  let onceStored: (() => void) | undefined
  let late: Array<() => void> | undefined
  let refuse = false
  const manager: BackgroundManager = new BackgroundManager({
    onBackgroundItemsChanged: (sessionID) => changed.push(sessionID),
    pluginContext: unsafeTestValue<PluginInput>({
      directory,
      client: { session: {
        create: async () => {
          const id = `ses_child_${basename(directory)}`
          if (newChildBusy) active.add(id)
          return { data: { id } }
        },
        get: async ({ path }: { path: { id: string } }) => {
          return { data: { id: path.id, directory } }
        },
        status: async () => ({ data: Object.fromEntries([...active].map((id) => [id, pausedAt.has(id)
          ? { type: "idle", paused: { at: pausedAt.get(id), state: "paused", mode: "soft", source: { kind: "tui" } } } : { type: "busy" }])) }),
        messages: async ({ path }: { path: { id: string } }) => ({ data: path.id === parent ? [...messages] : childMessages.get(path.id) ?? [] }),
        todo: async () => ({ data: [] }),
        abort: async () => ({ data: true }),
        promptAsync: async ({ path, body }: { path: { id: string }; body: { noReply?: boolean; parts: Part[]; model?: unknown } }) => {
          if (path.id !== parent) {
            childPrompts.push(body.model)
            childPrompted.resolve()
            return { data: {} }
          }
          beforeSend?.()
          if (refuse) {
            refuse = false
            return { error: { name: "ProtectedMessageHistoryError" }, response: { status: 409 } }
          }
          const id = `msg_${messages.length + 1}`
          prompts.push({ noReply: body.noReply === true, text: body.parts.map((part) => part.text ?? "").join("\n") })
          const parts = body.parts.map((part, index) => ({ ...part, id: `prt_${id}_${index}` }))
          messages.push({ info: { id, sessionID: parent, role: "user", time: { created: Date.now() } }, parts })
          for (const part of parts) {
            const tell = () => manager.handleEvent({ type: "message.part.updated", properties: { sessionID: parent, part: { ...part, sessionID: parent, messageID: id } } })
            if (late) late.push(tell)
            else tell()
          }
          onceStored?.()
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
    parent, manager, prompts, childPrompts, childPrompted: childPrompted.promise, active, pausedAt, changed, task, end,
    flush: () => manager["flushPendingParentWake"](parent),
    list: () => manager.listBackgroundItems(parent),
    set: (id: string, wake: "turn" | "queue") => manager.setResultWake(parent, id, wake),
    /** What opencode says before it stops an item a person named. */
    stopping: (id: string) => manager.setResultWake(parent, id, "queue", true),
    /** A person ends the child's own turn, and opencode stores it there. */
    endTurnOf: ({ sessionId = "" }: BackgroundTask, text = "Partial words") => {
      childMessages.set(sessionId, [{ info: { id: `msg_${sessionId}`, sessionID: sessionId, role: "assistant", finish: "tool-calls", ended: "cancel",
        time: { created: 2_000, completed: 3_000 } }, parts: text ? [{ type: "text", text }] : [] }])
    },
    refuseOnce: () => { refuse = true },
    /** The model answers the newest notice. */
    answerNotice: () => {
      const created = Date.now()
      const info = { id: "msg_notice_answer", sessionID: parent, role: "assistant", parentID: messages.at(-1)?.info.id, finish: "stop", time: { created, completed: created + 1 } }
      messages.push({ info, parts: [{ id: "prt_notice_answer", type: "text", text: "Read" }] })
      manager.handleEvent({ type: "message.updated", properties: { sessionID: parent, info } })
    },
    /** A person writes again, and the model answers. */
    answerNext: () => {
      const created = Date.now()
      messages.push({ info: { id: "msg_more", sessionID: parent, role: "user", time: { created } }, parts: [{ id: "prt_more", type: "text", text: "and now?" }] },
        { info: { id: "msg_more_answer", sessionID: parent, role: "assistant", parentID: "msg_more", finish: "stop", time: { created: created + 1, completed: created + 2 } }, parts: [{ id: "prt_more_answer", type: "text", text: "Done" }] })
      for (const { info } of messages.slice(-2)) manager.handleEvent({ type: "message.updated", properties: { sessionID: parent, info } })
    },
    /** opencode's request for a compaction and its summary. */
    compact: (end: Pick<Message["info"], "error" | "finish">) => {
      const created = Date.now()
      messages.push({ info: { id: "msg_compaction", sessionID: parent, role: "user", time: { created } }, parts: [{ type: "compaction" }] },
        { info: { id: "msg_summary", sessionID: parent, role: "assistant", parentID: "msg_compaction", summary: true, time: { created: created + 1, completed: created + 2 }, ...end }, parts: [{ type: "text", text: "Summary" }] })
    },
    /** Another session's message comes in: the hook hears of it before opencode stores it. One that starts a turn makes an undo final. */
    otherSessionWrites: async (startsTurn: boolean) => {
      const part = vibetermDelivery("vibeterm_prompt_session", "the build is green")
      await withRunningJobsClaim({ claimSession: (id, options) => options?.recoverDurableRuns === false ? undefined : manager.recoverInterruptedTaskRuns(id) },
        async () => {})({ sessionID: parent }, { parts: [part] })
      if (startsTurn) for (const { info } of messages.splice(0)) manager.handleEvent({ type: "message.removed", properties: { sessionID: parent, messageID: info.id } })
      const created = Date.now()
      messages.push({ info: { id: "msg_other", sessionID: parent, role: "user", time: { created }, ...(!startsTurn && { noReply: true }) }, parts: [{ ...part, id: "prt_other" }] })
      if (startsTurn) messages.push({ info: { id: "msg_other_answer", sessionID: parent, role: "assistant", parentID: "msg_other", finish: "stop", time: { created: created + 1, completed: created + 2 } }, parts: [{ id: "prt_other_answer", type: "text", text: "Good" }] })
    },
    /** The same when that prompt is not a person's. */
    removeUndone: () => {
      for (const { info } of messages.splice(0)) manager.handleEvent({ type: "message.removed", properties: { sessionID: parent, messageID: info.id } })
    },
    /** opencode deletes what an undo cut when the next prompt comes; here that is everything. */
    undoAndGoOn: () => {
      notePersonMessage(parent)
      for (const { info } of messages.splice(0)) manager.handleEvent({ type: "message.removed", properties: { sessionID: parent, messageID: info.id } })
      const created = Date.now() - 10_000
      messages.push({ info: { id: "msg_next", sessionID: parent, role: "user", time: { created } }, parts: [{ type: "text", text: "something else" }] },
        { info: { id: "msg_answer", sessionID: parent, role: "assistant", parentID: "msg_next", finish: "stop", time: { created: created + 1, completed: created + 2 } }, parts: [{ type: "text", text: "Done" }] })
    },
    /** What opencode stores when a person stops a turn while its bash command runs. */
    stop: (end: Pick<Message["info"], "error" | "finish" | "ended"> = { error: { name: "MessageAbortedError", data: { message: "Aborted", cause: "cancel", requester: "tui" } } }, agoMs = 60_000) => {
      const created = Date.now() - agoMs - 2
      messages.push(
        { info: { id: "msg_asked", sessionID: parent, role: "user", time: { created } }, parts: [{ type: "text", text: "start it and wait" }] },
        { info: { id: "msg_stopped", sessionID: parent, role: "assistant", parentID: "msg_asked", time: { created: created + 1, completed: created + 2 }, ...end },
        parts: [{ type: "step-start" }, { type: "tool", tool: "bash", state: { status: "completed", input: { command: "sleep 110" },
          output: "(no output)\n\n<shell_metadata>\nUser aborted the command\n</shell_metadata>", time: { start: created + 1, end: created + 2 } } }] },
      )
      manager.handleEvent({ type: "message.updated", properties: { sessionID: parent, info: messages.at(-1)?.info } })
    },
    /** Once opencode has stored the notice, before its request has returned. */
    beforeItReturns: (run: () => void) => {
      onceStored = () => { onceStored = undefined; run() }
    },
    /** From now on opencode's events of a stored notice come only when this is called, after its request has returned. */
    tellLate: () => {
      const events: Array<() => void> = []
      late = events
      return () => { for (const tell of events.splice(0)) tell() }
    },
    whileSending: (run: () => void) => {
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
      { id: "bg_default", tool: "task", title: "explore: job bg_default", childSessionID: expect.stringMatching(/^ses_bg_default_/), startedAt: 1_000, status: "running", wake: "turn" },
      { id: "bg_none", tool: "task", title: "explore: job bg_none", childSessionID: expect.stringMatching(/^ses_bg_none_/), startedAt: 1_000, status: "running", wake: "queue", failureStartsTurn: true },
      { id: "bg_paused", tool: "task", title: "explore: job bg_paused", childSessionID: expect.stringMatching(/^ses_bg_paused_/), startedAt: 1_000, status: "paused", note: "no account left", wake: "turn" },
    ])
    expect(r.set("bg_elsewhere", "queue")).toBeUndefined()
  })

  test("a task its launching call waits for is listed, switched and stopped only once that call has returned", async () => {
    const r = rig()
    const waiting = Promise.withResolvers<void>()
    const { id } = await r.manager.launch({ description: "watched", prompt: "work", agent: "explore", parentSessionId: r.parent,
      parentMessageId: "msg_0", waitedFor: waiting.promise })
    expect(r.list()).toEqual([])
    expect(r.set(id, "queue")).toBeUndefined()
    expect(await r.manager.stopBackgroundItem(r.parent, id)).toBeUndefined()

    r.changed.length = 0
    waiting.resolve()
    await waiting.promise
    expect(r.list()).toMatchObject([{ id, wake: "turn" }])
    expect(r.changed).toContain(r.parent)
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
    // opencode leaves it out once the model has read the message.
    expect(r.list()).toMatchObject([{ id: "bg_1", wake: "queue", resultMessageID: "msg_1" }])
  })

  // Seen on 2026-12-29: a person stopped the turn, and its subtask's notice started a new one 95 seconds later.
  test.each(["before", "after"] as const)("a task queued %s the person stopped the turn starts none when it ends, also not later", async (when) => {
    const r = rig()
    const task = r.task("bg_1")
    if (when === "before") r.set("bg_1", "queue")
    r.stop()
    if (when === "after") expect(r.set("bg_1", "queue")).toEqual({ wake: "queue", late: false })
    expect(r.list()).toMatchObject([{ id: "bg_1", status: "running", wake: "queue" }])

    await r.end(task)
    await r.flush()
    // A stored notice that is still owed a reply gets a second message, which starts a turn, from a later check.
    await r.flush()
    await r.flush()

    expect(r.prompts.map(({ noReply }) => noReply)).toEqual([true])
    expect(r.manager["hasUndeliveredParentWake"](r.parent)).toBe(false)
    expect(r.list()).toMatchObject([{ id: "bg_1", wake: "queue", wakeFixed: true, resultMessageID: "msg_3" }])
  })

  test("a stop alone switches nothing: the result of a task nobody queued starts a turn", async () => {
    const r = rig()
    const task = r.task("bg_1")
    r.stop()
    expect(r.list()).toMatchObject([{ id: "bg_1", wake: "turn" }])
    await r.end(task)
    await r.flush()
    expect(r.prompts.map(({ noReply }) => noReply)).toEqual([false])
  })

  test.each(["pending", "running"] as const)("a %s task a person stops ends, and its notice starts a turn only when its switch says so", async (status) => {
    for (const wake of ["queue", "turn"] as const) {
      const r = rig()
      r.task("bg_1", status === "pending" ? { status, sessionId: undefined, startedAt: undefined, queuedAt: new Date(1_000) } : {})
      r.active.clear()
      r.set("bg_1", wake)
      expect(await r.manager.stopBackgroundItem("ses_other", "bg_1")).toBeUndefined()
      expect(await r.manager.stopBackgroundItem(r.parent, "bg_1")).toBe(true)
      await r.flush()
      expect(r.prompts.map(({ noReply }) => noReply)).toEqual([wake === "queue"])
      expect(r.prompts[0]?.text).toContain("Stopped by the user")
      expect(await r.manager.stopBackgroundItem(r.parent, "bg_1")).toBeUndefined()
    }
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

  test("a switch after the task ended counts until its notice is queued, and is too late from then on", async () => {
    const r = rig()
    const ended = r.end(r.task("bg_1"))
    expect(r.set("bg_1", "queue")).toEqual({ wake: "queue", late: false })
    await ended
    expect(r.list()).toMatchObject([{ wake: "queue", wakeFixed: true }])
    expect(r.set("bg_1", "turn")).toEqual({ wake: "queue", late: true })
    await r.flush()
    expect(r.prompts.map(({ noReply }) => noReply)).toEqual([true])
  })

  test("a switch while the notice is on its way to the session, or is sent again after a refusal, is too late", async () => {
    const r = rig()
    await r.end(r.task("bg_1"))
    const answers: ReturnType<typeof r.set>[] = []
    r.refuseOnce()
    r.whileSending(() => answers.push(r.set("bg_1", "queue")))
    await r.flush()
    expect(r.prompts).toEqual([])
    answers.push(r.set("bg_1", "queue"))
    r.whileSending(() => answers.push(r.set("bg_1", "queue")))
    await r.flush()
    expect(answers).toEqual(Array(3).fill({ wake: "turn", late: true }))
    expect(r.prompts.map(({ noReply }) => noReply)).toEqual([false])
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

  test("a sibling the agent launched with wake none holds back the turn as before, unless a person queued it", async () => {
    const untouched = rig()
    untouched.task("bg_2", { wake: "none" })
    await untouched.end(untouched.task("bg_1"))
    await untouched.flush()
    expect(untouched.prompts.map(({ noReply }) => noReply)).toEqual([true])

    const switched = rig()
    switched.task("bg_2", { wake: "none" })
    switched.set("bg_2", "queue")
    await switched.end(switched.task("bg_1"))
    await switched.flush()
    expect(switched.prompts.map(({ noReply }) => noReply)).toEqual([false])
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

  test("a task a person stops by name reports without a turn, unless they had switched it to start one", async () => {
    for (const chosen of [false, true]) {
      const r = rig()
      const task = r.task("bg_1")
      if (chosen) r.set("bg_1", "turn")
      expect(r.stopping("bg_1")).toEqual({ wake: chosen ? "turn" : "queue", late: false })
      await r.end(task, "fail")
      await r.flush()
      expect(r.prompts.map(({ noReply }) => noReply)).toEqual([!chosen])
    }
  })

  test("a fan-out group reports without a turn only when a person stopped every member", async () => {
    for (const every of [true, false]) {
      const r = rig()
      r.manager.registerTaskGroup("grp_1", { size: 2, parentSessionId: r.parent })
      const [first, second] = [r.task("bg_1", { groupId: "grp_1" }), r.task("bg_2", { groupId: "grp_1" })]
      expect(r.stopping("bg_1")).toEqual({ wake: "turn", late: false })
      await r.end(first, "fail")
      if (every) expect(r.stopping("bg_2")).toEqual({ wake: "queue", late: false })
      await r.end(second)
      await r.flush()
      expect(r.prompts.map(({ noReply }) => noReply)).toEqual([every])
    }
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

  test("a run adopted after a restart keeps the person's choice, and its own wake decides about a pause as before", async () => {
    const r = rig()
    const sessionId = "ses_adopted"
    const recovery = r.manager["taskRecovery"]
    spyOn(recovery, "owns").mockReturnValue(true)
    spyOn(recovery, "recover").mockResolvedValue({ id: "bg_old", sessionId, parentSessionId: r.parent, parentMessageId: "msg_0",
      description: "job", prompt: "work", agent: "explore", status: "running" })
    r.active.add(sessionId)
    expect(await r.manager["adoptRecordedRun"]({ version: 1, runId: crypto.randomUUID(), parentSessionId: r.parent, taskId: "bg_1", childSessionId: sessionId,
      directory: "/", description: "job", agent: "explore", startedAt: Date.now(), resultWake: "queue",
      owner: { id: crypto.randomUUID(), hostname: "here", port: 1 } })).toBe(true)

    const task = r.manager.getTask("bg_1")
    if (!task) throw new Error("the run was not adopted")
    expect(task.wake).toBeUndefined()
    expect(r.list()).toMatchObject([{ id: "bg_1", wake: "queue" }])
    expect(r.list()[0]).not.toHaveProperty("failureStartsTurn")
    await r.end(task, "fail")
    await r.flush()
    expect(r.prompts.map(({ noReply }) => noReply)).toEqual([true])
  })

  describe("a new run of a task does not take over what was chosen for the run before", () => {
    const again = (r: ReturnType<typeof rig>) => {
      const task = r.task("bg_1", { status: "completed", completedAt: new Date(), resultWake: "queue", stoppedByPerson: true })
      const recovery = r.manager["taskRecovery"]
      spyOn(recovery, "owns").mockReturnValue(true)
      spyOn(recovery, "persist").mockResolvedValue(undefined)
      const sessionId = task.sessionId ?? ""
      const expectFresh = (before: string | undefined) => {
        expect(task.runId).not.toBe(before)
        expect(task.stoppedByPerson).toBeUndefined()
        const record = new TaskRunStore().read(r.parent, task.runId ?? "")
        expect(record).toMatchObject({ taskId: "bg_1" })
        expect(record).not.toHaveProperty("resultWake")
        expect(r.list().find(({ id, status }) => id === "bg_1" && status === "running")).toMatchObject({ wake: "turn" })
        r.manager["taskRunRecovery"].discard(task)
      }
      return { task, sessionId, before: task.runId, expectFresh }
    }

    test("when a foreground continuation of it goes to the background", async () => {
      const r = rig()
      const { sessionId, before, expectFresh } = again(r)
      await r.manager.adoptForegroundSession({ sessionId, parentSessionId: r.parent, description: "job", agent: "explore",
        wake: "each", startedAt: new Date() })
      expectFresh(before)
    })

    test("when it is resumed", async () => {
      const r = rig()
      const { sessionId, before, expectFresh } = again(r)
      await r.manager.resume({ sessionId, prompt: "go on", parentSessionId: r.parent, parentMessageId: "msg_1" })
      expectFresh(before)
    })

    test("when its child answers a prompt of its own", async () => {
      const r = rig()
      const { task, sessionId, before, expectFresh } = again(r)
      const candidate = { messageID: "msg_child", previousRunId: before, startedAt: new Date(), prompt: { created: Date.now(), waited: { text: "more" } } }
      spyOn(unsafeTestValue<{ canObserveDirectChildTurn: () => boolean }>(r.manager), "canObserveDirectChildTurn").mockReturnValue(true)
      r.manager["directChildTurns"].set(task, unsafeTestValue(candidate))
      await r.manager["confirmDirectChildTurn"](task, sessionId, unsafeTestValue(candidate))
      expectFresh(before)
    })
  })

  describe("a task a person stopped reads cancelled, also when opencode ended its child's turn", () => {
    test("in its notice, the list and the history, with the text it had", async () => {
      const r = rig()
      const task = r.task("bg_1")
      const attempt = ensureCurrentAttempt(task)
      r.stopping("bg_1")
      r.endTurnOf(task)
      await r.end(task)
      await r.flush()

      expect(task).toMatchObject({ status: "cancelled", stoppedByPerson: true })
      expect(attempt.status).toBe("cancelled")
      expect(r.list()).toMatchObject([{ id: "bg_1", status: "cancelled", wake: "queue" }])
      expect(r.manager.taskHistory.getByParentSession(r.parent)).toMatchObject([{ id: "bg_1", status: "cancelled" }])
      expect(r.prompts.map(({ noReply }) => noReply)).toEqual([true])
      expect(r.prompts[0]?.text).toMatch(/^status: cancelled$/m)
      expect(r.prompts[0]?.text).toMatch(/^next: /m)
      expect(r.prompts[0]?.text).toContain("Partial words")
    })

    test("a fork that had written nothing did not fail", async () => {
      const r = rig()
      const task = r.task("bg_1", { ownMessagesSince: 1_500 })
      r.endTurnOf(task, "")
      await r.end(task)
      expect({ status: task.status, error: task.error }).toEqual({ status: "cancelled", error: undefined })
    })

    // It is no failure, which would start one.
    test.each([["another task is at work", {}], ["its result was to start none", { wake: "none" }]] as const)("and starts no turn when %s", async (_when, options) => {
      const r = rig()
      const task = r.task("bg_1", options)
      if (!("wake" in options)) r.task("bg_2")
      const store = new TaskRunStore()
      r.manager["taskRunRecovery"].start(task, { owner: { id: crypto.randomUUID(), hostname: "127.0.0.1", port: 1 } })
      disposals.push(() => store.remove(r.parent, task.runId ?? ""))
      r.endTurnOf(task)
      await r.end(task)
      // Nor after a restart, when only the record is left.
      expect(store.read(r.parent, task.runId ?? "")?.terminal?.shouldReply).toBe(false)
      await r.flush()
      expect(r.prompts.map(({ noReply }) => noReply)).toEqual([true])
    })

    test("and a run the child began meanwhile keeps its own status", async () => {
      const r = rig()
      const task = r.task("bg_1")
      r.endTurnOf(task)
      const ending = r.end(task)
      Object.assign(task, { runId: crypto.randomUUID(), status: "running" })
      await ending
      expect(task.status).toBe("running")
      expect(task.stoppedByPerson).toBeUndefined()
    })
  })

  test("a cancel whose tool call reports it leaves no row", async () => {
    const r = rig()
    r.task("bg_1")
    await r.manager.cancelTask("bg_1", { source: "background_cancel", skipNotification: true })
    expect(r.list()).toEqual([])
    expect(r.changed).toContain(r.parent)
  })

  test("a Stop between two steps counts from when it came: a result from before it is stored, the next one starts a turn", async () => {
    const r = rig()
    await r.end(r.task("bg_before"))
    r.stop({ finish: "tool-calls", ended: "cancel" })
    await r.flush()
    expect(r.prompts.map(({ noReply }) => noReply)).toEqual([true])

    releaseAllPromptAsyncReservationsForTesting()
    await r.end(r.task("bg_after"))
    await r.flush()
    expect(r.prompts.map(({ noReply }) => noReply)).toEqual([true, false])
  })

  // A tab opened again finds the pause of a child it takes over anew.
  test.each([["before", 120_000, true], ["after", 30_000, false]] as const)("a child's pause from %s the Stop, read only now, starts a turn only when it came after it", async (_when, agoMs, noReply) => {
    const r = rig()
    const task = r.task("bg_1")
    r.stop()
    r.pausedAt.set(task.sessionId ?? "", Date.now() - agoMs)
    await r.manager["pollRunningTasks"]()
    await r.flush()
    expect(r.prompts.map((prompt) => [prompt.text.includes("\nstatus: paused\n"), prompt.noReply])).toEqual([[true, noReply]])
  })

  test.each(["it was stored in", "it had started"] as const)("a result is sent again, once, after an undo took back the stopped turn %s", async (how) => {
    const r = rig()
    const task = r.task("bg_1")
    const recovery = r.manager["taskRunRecovery"]
    recovery.start(task, { owner: { id: crypto.randomUUID(), hostname: "127.0.0.1", port: 1 } })
    disposals.push(() => new TaskRunStore().remove(r.parent, task.runId ?? ""))
    const recover = async () => {
      releaseAllPromptAsyncReservationsForTesting()
      await recovery.recover(r.parent)
      await r.flush()
    }
    await r.end(task)
    if (how === "it had started") await r.flush()
    r.stop({ error: { name: "MessageAbortedError", data: { cause: "cancel", requester: "tui-revert" } } }, 0)
    await recover()
    await recover()
    expect(r.prompts.map(({ noReply }) => noReply)).toEqual([how === "it was stored in"])

    r.undoAndGoOn()
    await recover()
    await recover()
    expect(r.prompts).toHaveLength(2)
    expect(r.prompts[1]).toMatchObject({ noReply: false, text: expect.stringContaining("bg_1") })
  })

  test.each([["goes on", false], ["stops again at once", true]] as const)("a result taken back seconds after it was sent is sent again when the person %s, as soon as the next prompt", async (_how, stopsAgain) => {
    const r = rig()
    const task = r.task("bg_1")
    const recovery = r.manager["taskRunRecovery"]
    recovery.start(task, { owner: { id: crypto.randomUUID(), hostname: "127.0.0.1", port: 1 } })
    disposals.push(() => new TaskRunStore().remove(r.parent, task.runId ?? ""))
    // Past the prompt gate's hold after a prompt, well within the time in which it takes the same prompt for a double.
    const later = async () => {
      setSystemTime(Date.now() + 3_000)
      await recovery.recover(r.parent)
      await r.flush()
    }
    await r.end(task)
    await r.flush()
    r.stop(undefined, 0)
    await later()
    for (const round of [1, 2]) {
      r.undoAndGoOn()
      if (stopsAgain) r.stop(undefined, 0)
      await later()
      expect(r.prompts.map(({ noReply }) => noReply)).toEqual([false, ...Array(round).fill(stopsAgain)])
      if (!stopsAgain) r.stop(undefined, 0)
      await later()
      expect(r.prompts).toHaveLength(round + 1)
    }
  })

  test("a result counts from the child's end, not from when its notice was ready", async () => {
    const r = rig()
    const task = r.task("bg_1")
    const notice = r.manager["captureTaskNotice"](task)
    r.stop(undefined, 0)
    setSystemTime(Date.now() + 3_000)
    task.status = "completed"
    await r.manager["notifyParentSession"](task, notice)
    await r.flush()
    expect(r.prompts.map(({ noReply }) => noReply)).toEqual([true])
  })

  test.each([["waits quietly", "queue", false], ["ended while a sibling ran", "turn", true]] as const)("a result that %s is stored again, once and without a turn, after an undo, and its record goes once a later turn has answered", async (_name, wake, sibling) => {
    const r = rig()
    const task = r.task("bg_1")
    const other = sibling ? r.task("bg_2") : undefined
    const recovery = r.manager["taskRunRecovery"]
    recovery.start(task, { owner: { id: crypto.randomUUID(), hostname: "127.0.0.1", port: 1 } })
    const store = new TaskRunStore()
    const recorded = () => store.read(r.parent, task.runId ?? "") !== undefined
    disposals.push(() => store.remove(r.parent, task.runId ?? ""))
    const later = async () => {
      setSystemTime(Date.now() + 5_000)
      await recovery.recover(r.parent)
      await r.flush()
    }
    if (!other) r.set("bg_1", wake)
    await r.end(task)
    await r.flush()
    await later()
    await later()
    expect(r.prompts.map(({ noReply }) => noReply)).toEqual([true])
    expect(recorded()).toBe(true)

    r.undoAndGoOn()
    await later()
    await later()
    expect(r.prompts.map(({ noReply }) => noReply)).toEqual([true, true])
    expect(recorded()).toBe(true)

    setSystemTime(Date.now() + 5_000)
    r.answerNext()
    await later()
    expect(r.prompts).toHaveLength(2)
    expect(recorded()).toBe(false)
  })

  test.each([["waits quietly", "queue", true], ["starts a turn", "turn", false]] as const)("a result that %s and is undone before its receipt was checked is sent again once", async (_name, wake, noReply) => {
    const r = rig()
    const task = r.task("bg_1")
    const recovery = r.manager["taskRunRecovery"]
    recovery.start(task, { owner: { id: crypto.randomUUID(), hostname: "127.0.0.1", port: 1 } })
    disposals.push(() => new TaskRunStore().remove(r.parent, task.runId ?? ""))
    r.set("bg_1", wake)
    await r.end(task)
    await r.flush()
    expect(r.manager.hasPendingParentWake(r.parent)).toBe(true)
    r.manager.handleEvent({ type: "message.removed", properties: { sessionID: r.parent, messageID: "msg_unrelated" } })
    expect(r.manager.hasPendingParentWake(r.parent)).toBe(true)

    r.undoAndGoOn()
    expect(r.manager.hasPendingParentWake(r.parent)).toBe(false)
    for (let round = 0; round < 3; round++) {
      setSystemTime(Date.now() + 5_000)
      await recovery.recover(r.parent)
      await r.flush()
    }
    expect(r.prompts.map((prompt) => prompt.noReply)).toEqual([noReply, noReply])
  })

  const undoable = async (wake: "turn" | "queue") => {
    const r = rig()
    const task = r.task("bg_1")
    const recovery = r.manager["taskRunRecovery"]
    recovery.start(task, { owner: { id: crypto.randomUUID(), hostname: "127.0.0.1", port: 1 } })
    disposals.push(() => new TaskRunStore().remove(r.parent, task.runId ?? ""))
    r.set("bg_1", wake)
    await r.end(task)
    /** What the recovery does by itself, without another message or a timer. */
    const settled = async () => {
      await recovery["checking"].get(r.parent)
      await r.flush()
    }
    return { ...r, recovery, settled }
  }

  test.each([["queue", true], ["turn", false]] as const)("a result (%s) undone after its run's checks had run out is sent again with this message, not only the next", async (wake, noReply) => {
    const r = await undoable(wake)
    await r.flush()
    clearTimeout(r.recovery["timers"].get(r.parent))
    r.recovery["timers"].delete(r.parent)
    r.recovery["retries"].set(r.parent, 1_000)
    setSystemTime(Date.now() + 5_000)

    // opencode tells of the person's message first and deletes what the undo took back then.
    await r.manager.recoverInterruptedTaskRuns(r.parent)
    expect(r.recovery["timers"].has(r.parent)).toBe(false)
    r.undoAndGoOn()
    await r.settled()
    expect(r.prompts.map((prompt) => prompt.noReply)).toEqual([noReply, noReply])
  })

  test.each([["queue", true], ["turn", false]] as const)("a result (%s) undone before its request has returned is sent again once", async (wake, noReply) => {
    const r = await undoable(wake)
    r.beforeItReturns(r.undoAndGoOn)
    await r.flush()
    expect(r.manager.hasPendingParentWake(r.parent)).toBe(false)
    const tell = r.tellLate()
    for (let round = 0; round < 3; round++) {
      setSystemTime(Date.now() + 5_000)
      await r.recovery.recover(r.parent, false, true)
      await r.flush()
      // The one sent again is followed like any other.
      if (round === 0) expect(r.manager.hasPendingParentWake(r.parent)).toBe(true)
      tell()
    }
    expect(r.prompts.map((prompt) => prompt.noReply)).toEqual([noReply, noReply])
  })

  // Seen in review on 2027-01-02: the Stop goes with the message that held it, and the result started a turn again.
  test.each(["turn", "queue"] as const)("a result whose turn a person stopped and undid starts no other when a later result (%s) makes the undo final", async (wake) => {
    const r = await undoable("turn")
    const later = async () => {
      setSystemTime(Date.now() + 5_000)
      await r.recovery.recover(r.parent, false, true)
      await r.flush()
    }
    const other = r.task("bg_2")
    await r.flush()
    r.stop(undefined, 0)
    await later()
    expect(r.prompts.map(({ noReply }) => noReply)).toEqual([false])

    r.set("bg_2", wake)
    r.whileSending(r.removeUndone)
    await r.end(other)
    await r.flush()
    if (wake === "turn") r.answerNotice()
    for (let round = 0; round < 4; round++) await later()
    const sent = () => r.prompts.map(({ text, noReply }) => [text.includes("bg_2") ? "bg_2" : "bg_1", noReply])
    expect(sent()).toEqual([["bg_1", false], ["bg_2", wake === "queue"], ["bg_1", true]])

    // The model reads both with the person's next message.
    notePersonMessage(r.parent)
    setSystemTime(Date.now() + 5_000)
    r.answerNext()
    for (let round = 0; round < 2; round++) await later()
    expect(sent()).toHaveLength(3)
  })

  test.each([["starts a turn", true], ["stays quiet, and a later result starts one", false]] as const)("nor does it when another session's message %s", async (_how, startsTurn) => {
    const r = await undoable("turn")
    const later = async () => {
      setSystemTime(Date.now() + 5_000)
      await r.recovery.recover(r.parent, false, true)
      await r.flush()
    }
    const other = startsTurn ? undefined : r.task("bg_2")
    await r.flush()
    r.stop(undefined, 0)
    await later()
    setSystemTime(Date.now() + 5_000)
    await r.otherSessionWrites(startsTurn)
    setSystemTime(Date.now() + 5_000)
    if (other) {
      r.set("bg_2", "turn")
      r.whileSending(r.removeUndone)
      await r.end(other)
      await r.flush()
      r.answerNotice()
    }
    for (let round = 0; round < 4; round++) await later()
    expect(r.prompts.map(({ text, noReply }) => [text.includes("bg_2") ? "bg_2" : "bg_1", noReply]))
      .toEqual([["bg_1", false], ...(other ? [["bg_2", false]] : []), ["bg_1", true]])
  })

  test("the record of a quiet result that no turn reads goes after a day, also while its process runs on", async () => {
    const r = rig()
    const task = r.task("bg_1")
    const recovery = r.manager["taskRunRecovery"]
    recovery.start(task, { owner: { id: crypto.randomUUID(), hostname: "127.0.0.1", port: 1 } })
    const store = new TaskRunStore()
    const recorded = () => store.read(r.parent, task.runId ?? "") !== undefined
    disposals.push(() => store.remove(r.parent, task.runId ?? ""))
    r.set("bg_1", "queue")
    await r.end(task)
    await r.flush()
    // Settles the receipt of the stored result, as its own check does after 5 s.
    await r.flush()
    await recovery.recover(r.parent)
    expect(recorded()).toBe(true)

    setSystemTime(Date.now() + 25 * 60 * 60_000)
    await recovery.recover(r.parent)
    expect(recorded()).toBe(false)
    expect(r.prompts).toHaveLength(1)
  })

  test.each([["finished", { finish: "stop" }, false], ["failed", { error: { name: "APIError" } }, true]] as const)("the record of a quiet result no turn has read after a compaction that %s", async (_how, end, kept) => {
    const r = rig()
    const task = r.task("bg_1")
    const recovery = r.manager["taskRunRecovery"]
    recovery.start(task, { owner: { id: crypto.randomUUID(), hostname: "127.0.0.1", port: 1 } })
    const store = new TaskRunStore()
    disposals.push(() => store.remove(r.parent, task.runId ?? ""))
    r.set("bg_1", "queue")
    await r.end(task)
    await r.flush()
    await r.flush()
    r.compact(end)
    await recovery.recover(r.parent)
    expect(store.read(r.parent, task.runId ?? "") !== undefined).toBe(kept)
    expect(r.prompts).toHaveLength(1)
  })
})

describe("a person's Stop on a parent whose child runs on its loaner tier", () => {
  const NO_ACCOUNT = { name: "APIError", data: { message: "No currently eligible profile in the requested loaner tier", statusCode: 503 } }
  function tierRig() {
    const r = rig({ newChildBusy: false })
    const listed = spyOn(engineModels, "listedByEngine").mockReturnValue(true)
    const lists = spyOn(engineModels, "engineLists").mockReturnValue(true)
    const parentOn = (providerID: string) => setRunningModel(r.parent, `msg_${providerID}`, { providerID, modelID: "parent-model" })
    parentOn("anthropic-unrestricted")
    disposals.push(() => { listed.mockRestore(); lists.mockRestore(); clearSessionModel(r.parent) })
    const task = r.task("bg_1", {
      model: { providerID: "openai-unrestricted", modelID: "gpt-6.2-sol" }, parentModel: { providerID: "anthropic-unrestricted", modelID: "parent-model" },
      fallbackChain: [{ providers: ["anthropic-unrestricted"], model: "claude-opus-5-5", inheritedTier: "unrestricted" }],
    })
    /** The child's step fails, and its fallback has been sent its prompt. */
    const fallsBack = async () => {
      const sessionID = task.sessionId ?? ""
      r.manager.handleEvent({ type: "message.updated", properties: { sessionID, info: { id: "msg_child", sessionID, role: "assistant", parentID: "msg_work", error: NO_ACCOUNT, time: { created: Date.now() } } } })
      await awaitWithinTestBudget(r.childPrompted, "the prompt to the child's fallback")
    }
    return { ...r, task, parentOn, fallsBack, results: () => r.prompts.filter(({ text }) => text.includes("\nstatus: completed\n")) }
  }

  test("the child goes to its fallback on that tier, which starts no turn; its result then does, once", async () => {
    const r = tierRig()
    r.stop(undefined, 0)
    await r.fallsBack()
    expect(r.childPrompts).toEqual([{ providerID: "anthropic-unrestricted", modelID: "claude-opus-5-5" }])
    await r.flush()
    await r.flush()
    expect(r.prompts.map(({ noReply }) => noReply)).not.toContain(false)
    expect(r.results()).toEqual([])

    setSystemTime(Date.now() + 3_000)
    await r.end(r.task)
    await r.flush()
    await r.flush()
    expect(r.results().map(({ noReply }) => noReply)).toEqual([false])
    expect(r.prompts.map(({ text }) => text).join()).toContain("status: queued again on a fallback model")
  })

  test("after an undo the child stays where it runs, its fallback goes by what the parent runs on since, and its result comes once", async () => {
    const r = tierRig()
    r.stop({ error: { name: "MessageAbortedError", data: { cause: "cancel", requester: "tui-revert" } } }, 0)
    expect(r.task.model?.providerID).toBe("openai-unrestricted")
    r.undoAndGoOn()
    r.parentOn("anthropic")
    expect(r.task).toMatchObject({ status: "running", model: { providerID: "openai-unrestricted" } })
    await r.fallsBack()
    expect(r.childPrompts).toEqual([{ providerID: "anthropic", modelID: "claude-opus-5-5" }])
    setSystemTime(Date.now() + 3_000)
    await r.end(r.task)
    await r.flush()
    await r.flush()
    expect(r.results().map(({ noReply }) => noReply)).toEqual([false])
  })
})
