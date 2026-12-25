import { afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from "bun:test"
import { createOpencodeClient } from "@opencode-ai/sdk"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import type { OpencodeClient } from "./opencode-client"
import { createSilentChildWatch } from "./silent-child"
import type { BackgroundTask } from "./types"

const MINUTE = 60_000
const LIMIT = 30 * MINUTE
const START = new Date("2026-12-25T06:00:00.000Z").getTime()

type Messages = unknown[] | "unreadable"
type World = { messages: Messages; updated: number | "unreadable"; beforeReply?: () => void }

const toolStep = (status: string) => ({
  info: { id: "msg_step", role: "assistant" },
  parts: [{ type: "tool", tool: "bash", state: { status } }],
})
const queuedPrompt = { info: { id: "msg_user", role: "user" }, parts: [{ type: "text", text: "next" }] }
const unreadable = () =>
  Response.json({ name: "UnknownError", data: { message: "database is locked" } }, { status: 500 })

/** A busy status whose stage began at the given time. */
const busy = (names: string[], since = START, also: string[] = []) => ({
  type: "busy",
  stage: { path: names.map((name) => ({ name, since })), also: also.map((name) => ({ name, since })) },
})
const WAITING = ["session.turn", "session.step", "llm.request", "llm.wait"]
const retry = (attempt: number, since: number) => ({
  ...busy(["session.turn", "session.step", "retry.wait"], since),
  type: "retry",
  attempt,
  message: "Provider is\noverloaded",
})

/** Watches one child through the real SDK client, on a server that answers from `world`. */
function watchChild(over: Partial<BackgroundTask> = {}, config: object = {}, hasOwnWork: () => boolean = () => false) {
  const world: World = { messages: [], updated: START }
  const client = createOpencodeClient({
    baseUrl: "http://127.0.0.1:1",
    fetch: async (request: Request) => {
      world.beforeReply?.()
      if (new URL(request.url).pathname.endsWith("/message"))
        return world.messages === "unreadable" ? unreadable() : Response.json(world.messages)
      return world.updated === "unreadable"
        ? unreadable()
        : Response.json({ id: "ses-1", time: { created: START, updated: world.updated } })
    },
  })
  const task: BackgroundTask = {
    id: "bg_1",
    sessionId: "ses-1",
    parentSessionId: "ses-parent",
    parentMessageId: "msg-1",
    description: "look around",
    prompt: "test",
    agent: "explore",
    status: "running",
    startedAt: new Date(START),
    progress: { toolCalls: 1, lastUpdate: new Date(START) },
    ...over,
  }
  const notices: string[] = []
  const tell = mock(async (_task: BackgroundTask, notice: string) => {
    notices.push(notice)
  })
  const watch = createSilentChildWatch({
    client: unsafeTestValue<OpencodeClient>(client),
    directory: "/work",
    hasOwnWork,
    config: { staleTimeoutMs: LIMIT, messageStalenessTimeoutMs: LIMIT, ...config },
    tell,
  })
  let now = START
  /** Polls once a minute for that many minutes. */
  const pass = async (minutes: number, status: unknown | ((now: number) => unknown)) => {
    for (let minute = 0; minute < minutes; minute++) {
      now += MINUTE
      setSystemTime(now)
      await watch(task, "ses-1", typeof status === "function" ? status(now) : status)
    }
  }
  const sleep = (minutes: number) => {
    now += minutes * MINUTE
  }
  return { world, task, notices, tell, pass, sleep, now: () => now }
}

beforeEach(() => {
  setSystemTime(START)
})
afterEach(() => {
  setSystemTime()
})

describe("a busy child that stays silent", () => {
  test("its parent is told once, with what it does and how to stop it, and the task runs on", async () => {
    const child = watchChild()
    await child.pass(30, busy(WAITING))
    expect(child.notices).toEqual([])
    await child.pass(100, busy(WAITING))
    expect(child.notices).toHaveLength(1)
    expect(child.notices[0]).toContain("[BACKGROUND TASK SILENT]")
    expect(child.notices[0]).toContain("`llm.wait`")
    expect(child.notices[0]).toContain('background_cancel(taskId="bg_1")')
    expect(child.task.status).toBe("running")
  })

  test("a task without any progress has its own limit", async () => {
    const child = watchChild({ progress: undefined }, { messageStalenessTimeoutMs: 10 * MINUTE })
    await child.pass(12, busy(WAITING))
    expect(child.notices).toHaveLength(1)
  })

  test.each([
    ["staleTimeoutMs", {}],
    ["messageStalenessTimeoutMs", { progress: undefined }],
  ])("%s 0 turns the notice off", async (setting, over) => {
    const child = watchChild(over, { [setting]: 0 })
    await child.pass(300, busy(WAITING))
    expect(child.notices).toEqual([])
  })

  test("an opencode without stages is watched too", async () => {
    const child = watchChild()
    child.world.messages = [toolStep("running"), toolStep("completed")]
    await child.pass(60, { type: "busy" })
    expect(child.notices).toHaveLength(1)
    expect(child.notices[0]).toContain("Doing: not known")
  })

  test("a parent that could not be told is told at the next poll", async () => {
    const child = watchChild()
    child.tell.mockRejectedValueOnce(new Error("parent unreadable"))
    await child.pass(40, busy(WAITING))
    expect(child.notices).toHaveLength(1)
  })
})

describe("what ends a silence", () => {
  test("output, and the next silence is told again", async () => {
    const child = watchChild()
    await child.pass(31, busy(WAITING))
    child.task.progress = { toolCalls: 2, lastUpdate: new Date(child.now()) }
    await child.pass(30, busy(WAITING))
    expect(child.notices).toHaveLength(1)
    await child.pass(5, busy(WAITING))
    expect(child.notices).toHaveLength(2)
  })

  test("a new stage", async () => {
    const child = watchChild()
    await child.pass(20, busy(WAITING))
    await child.pass(30, busy([...WAITING.slice(0, 3), "llm.reasoning"], START + 20 * MINUTE))
    expect(child.notices).toEqual([])
    await child.pass(5, busy([...WAITING.slice(0, 3), "llm.reasoning"], START + 20 * MINUTE))
    expect(child.notices).toHaveLength(1)
  })

  test("work that the engine stored without its events arriving here", async () => {
    const child = watchChild()
    child.world.updated = START + 25 * MINUTE
    await child.pass(55, busy(WAITING))
    expect(child.notices).toEqual([])
    expect(child.task.progress?.lastUpdate.getTime()).toBe(child.world.updated)
    await child.pass(5, busy(WAITING))
    expect(child.notices).toHaveLength(1)
  })

  test("a gap between two polls: the silence counts anew, but is not told twice", async () => {
    const child = watchChild()
    await child.pass(20, busy(WAITING))
    child.sleep(8 * 60)
    await child.pass(30, busy(WAITING))
    expect(child.notices).toEqual([])
    await child.pass(5, busy(WAITING))
    expect(child.notices).toHaveLength(1)
    child.sleep(8 * 60)
    await child.pass(60, busy(WAITING))
    expect(child.notices).toHaveLength(1)
  })
})

describe("failed requests", () => {
  test("their retries go on with the silence, and the parent gets the last error even between two of them", async () => {
    const child = watchChild()
    await child.pass(60, (now: number) => ((now / MINUTE) % 2 ? retry(now / MINUTE, now) : busy(WAITING, now)))
    expect(child.notices).toHaveLength(1)
    expect(child.notices[0]).toContain("Last error: Provider is overloaded")
    await child.pass(2, busy(WAITING, child.now()))
    expect(child.notices).toHaveLength(1)
  })
})

describe("a child that may be silent", () => {
  test.each([
    ["runs a tool", busy(["session.turn", "llm.request", "tool.run"]), []],
    ["runs a tool beside other work", busy(WAITING, START, ["tool.run"]), []],
    ["runs a tool that its stage does not show", busy(WAITING), [toolStep("running"), queuedPrompt]],
    ["runs a tool on an opencode without stages", { type: "busy" }, [toolStep("pending")]],
    ["waits for a permission", busy(["session.turn", "permission.wait"]), []],
    ["waits for an answer", busy(["session.turn", "question.wait"]), []],
    ["waits for SQLite", busy(["session.turn", "sqlite.wait"]), []],
    ["compacts", busy(["session.turn", "compaction.run", "llm.wait"]), []],
  ])("is not reported while it %s, and its silence starts afterwards", async (_name, status, messages) => {
    const child = watchChild()
    child.world.messages = messages
    await child.pass(200, status)
    expect(child.notices).toEqual([])
    child.world.messages = []
    await child.pass(1, busy(WAITING))
    expect(child.notices).toEqual([])
    await child.pass(35, busy(WAITING))
    expect(child.notices).toHaveLength(1)
  })
})

describe("an idle child that has not finished", () => {
  const IDLE = { type: "idle" }

  test("its parent is told once at taskTtlMs that it still takes a slot, whatever the two other limits are", async () => {
    const child = watchChild({}, { taskTtlMs: 60 * MINUTE, staleTimeoutMs: 5 * MINUTE })
    await child.pass(60, IDLE)
    expect(child.notices).toEqual([])
    await child.pass(100, IDLE)
    expect(child.notices).toHaveLength(1)
    expect(child.notices[0]).toContain("[BACKGROUND TASK SILENT]")
    expect(child.notices[0]).toContain("takes a slot")
    expect(child.task.status).toBe("running")
  })

  test("taskTtlMs 0 turns the notice off", async () => {
    const child = watchChild({}, { taskTtlMs: 0 })
    await child.pass(300, IDLE)
    expect(child.notices).toEqual([])
  })

  test("it is told anew after a silence in failed requests", async () => {
    const child = watchChild()
    await child.pass(40, (now: number) => retry(now / MINUTE, now))
    await child.pass(30, IDLE)
    expect(child.notices).toHaveLength(1)
    await child.pass(5, IDLE)
    expect(child.notices).toHaveLength(2)
    expect(child.notices[1]).not.toContain("Last error")
  })

  test("nothing is told while work of its own runs, and the silence starts when that ends", async () => {
    let running = true
    const child = watchChild({}, {}, () => running)
    await child.pass(300, IDLE)
    running = false
    await child.pass(30, IDLE)
    expect(child.notices).toEqual([])
    await child.pass(5, IDLE)
    expect(child.notices).toHaveLength(1)
  })
})

describe("what cannot be told for sure", () => {
  test.each([
    ["its messages", { messages: "unreadable" as const }],
    ["its session", { updated: "unreadable" as const }],
  ])("nothing is told while %s cannot be read", async (_name, over) => {
    const child = watchChild()
    Object.assign(child.world, over)
    await child.pass(60, busy(WAITING))
    expect(child.notices).toEqual([])
    Object.assign(child.world, { messages: [], updated: START })
    await child.pass(1, busy(WAITING))
    expect(child.notices).toHaveLength(1)
  })

  test.each([
    [
      "the task ends",
      (task: BackgroundTask) => {
        task.status = "completed"
      },
    ],
    [
      "new output arrives",
      (task: BackgroundTask) => {
        task.progress = { toolCalls: 2, lastUpdate: new Date() }
      },
    ],
    [
      "the task starts another run",
      (task: BackgroundTask) => {
        task.runId = "run-2"
      },
    ],
  ])("nothing is told when %s while the child is read", async (_name, change) => {
    const child = watchChild({ runId: "run-1" })
    await child.pass(30, busy(WAITING))
    child.world.beforeReply = () => change(child.task)
    await child.pass(1, busy(WAITING))
    expect(child.notices).toEqual([])
  })
})
