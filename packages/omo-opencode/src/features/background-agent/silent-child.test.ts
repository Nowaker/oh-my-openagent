import { afterEach, beforeEach, describe, expect, jest, mock, setSystemTime, test } from "bun:test"
import { createOpencodeClient } from "@opencode-ai/sdk"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import type { OpencodeClient } from "./opencode-client"
import { createSilentChildWatch } from "./silent-child"
import type { SessionStatusMap } from "./task-poller"
import type { BackgroundTask } from "./types"

const MINUTE = 60_000
const LIMIT = 30 * MINUTE
const START = new Date("2026-12-25T06:00:00.000Z").getTime()

type Messages = unknown[] | "unreadable"
type World = {
  messages: Messages
  updated: number | "unreadable"
  beforeReply?: (request: Request) => void
  /** The path end of the reads of ses-1 that never answer. */
  hangs?: string
  /** What the status read before the notice finds, when it is not what the poll saw. */
  statusNow?: unknown
  /** What an idle child still has open when that is read for the notice. */
  openWork?: string
}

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

/** Watches a child through the real SDK client, on a server that answers from `world`. */
function watchChild(over: Partial<BackgroundTask> = {}, config: object = {}, hasOwnWork: () => boolean = () => false) {
  const world: World = { messages: [], updated: START }
  const client = createOpencodeClient({
    baseUrl: "http://127.0.0.1:1",
    fetch: async (request: Request) => {
      const { pathname } = new URL(request.url)
      world.beforeReply?.(request)
      if (world.hangs && pathname.includes("ses-1") && pathname.endsWith(world.hangs))
        return new Promise<Response>(() => {})
      if (pathname.endsWith("/message"))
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
  const prepareNotice = mock(async (_task: BackgroundTask) => (notice: string) => {
    notices.push(notice)
  })
  let polled: unknown
  const watch = createSilentChildWatch({
    client: unsafeTestValue<OpencodeClient>(client),
    directory: "/work",
    tasks: () => [task],
    hasOwnWork,
    readOpenWork: async () => world.openWork,
    readStatuses: async () => {
      const status = world.statusNow ?? polled
      return status === "unreadable"
        ? undefined
        : status === "unlisted"
          ? {}
          : unsafeTestValue<SessionStatusMap>({ "ses-1": status, "ses-2": status })
    },
    config: { staleTimeoutMs: LIMIT, messageStalenessTimeoutMs: LIMIT, ...config },
    prepareNotice,
  })
  let now = START
  /** What a poll sees of a task in its present run and attempt. */
  const observe = (status: unknown, of = task, idle: { mayGoOn?: boolean; openWork?: boolean } = {}) => {
    const { runId, currentAttemptID } = of
    const isCurrent = () => of.status === "running" && of.runId === runId && of.currentAttemptID === currentAttemptID
    watch.observe({ task: of, sessionID: of.sessionId ?? "", status, ...idle, isCurrent })
  }
  /** Polls after another minute. */
  const poll = (status: unknown) => {
    now += MINUTE
    setSystemTime(now)
    polled = status
    observe(status)
  }
  /** Polls once a minute for that many minutes, each time until the child is checked. */
  const pass = async (minutes: number, status: unknown | ((now: number) => unknown)) => {
    for (let minute = 0; minute < minutes; minute++) {
      poll(typeof status === "function" ? status(now + MINUTE) : status)
      await watch.checks.get(task)
    }
  }
  const sleep = (minutes: number) => {
    now += minutes * MINUTE
  }
  return { world, task, watch, notices, prepareNotice, observe, poll, pass, sleep, now: () => now }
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
    child.prepareNotice.mockRejectedValueOnce(new Error("parent unreadable"))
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

  test("nothing is told while something may set it going again, and the silence starts when that ends", async () => {
    const child = watchChild()
    for (let minute = 1; minute <= 300; minute++) {
      child.sleep(1)
      setSystemTime(child.now())
      child.observe(IDLE, child.task, { mayGoOn: true })
    }
    await child.pass(30, IDLE)
    expect(child.notices).toEqual([])
    await child.pass(5, IDLE)
    expect(child.notices).toHaveLength(1)
  })

  describe("with todos or a goal still open", () => {
    /** Polls once a minute, each time until the child is checked. */
    const pass = async (child: ReturnType<typeof watchChild>, minutes: number) => {
      for (let minute = 0; minute < minutes; minute++) {
        child.sleep(1)
        setSystemTime(child.now())
        child.observe(IDLE, child.task, { openWork: true })
        await child.watch.checks.get(child.task)
      }
    }

    test("its parent is told once, after twice taskTtlMs, and what is still open", async () => {
      const child = watchChild({}, { taskTtlMs: 60 * MINUTE })
      child.world.statusNow = IDLE
      child.world.openWork = 'todo "Finish the review"; goal "Ship it"'
      await pass(child, 120)
      expect(child.notices).toEqual([])
      await pass(child, 200)
      expect(child.notices).toHaveLength(1)
      expect(child.notices[0]).toContain('Still open: todo "Finish the review"; goal "Ship it"')
      expect(child.notices[0]).toContain("takes a slot")
    })

    test("nothing is told when nothing is open any more at that moment, and 0 turns it off", async () => {
      const closed = watchChild()
      closed.world.statusNow = IDLE
      await pass(closed, 100)
      expect(closed.notices).toEqual([])
      const off = watchChild({}, { taskTtlMs: 0 })
      off.world.statusNow = IDLE
      off.world.openWork = 'todo "Finish the review"'
      await pass(off, 200)
      expect(off.notices).toEqual([])
    })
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
    [
      "the task starts another attempt",
      (task: BackgroundTask) => {
        task.currentAttemptID = "attempt-2"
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

describe("a read that never answers", () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  test.each(["/message", "/ses-1"])(
    "holds up no other child, and %s is read again after its deadline",
    async (path) => {
      const child = watchChild()
      const other: BackgroundTask = { ...child.task, id: "bg_2", sessionId: "ses-2" }
      await child.pass(30, busy(WAITING))
      child.observe(busy(WAITING), other)
      const asked = Promise.withResolvers<void>()
      let reads = 0
      child.world.hangs = path
      let signal: AbortSignal | undefined
      child.world.beforeReply = (request) => {
        if (!request.url.includes("ses-1")) return
        signal = request.signal
        reads++
        if (reads === (path === "/message" ? 1 : 2)) asked.resolve()
      }

      child.poll(busy(WAITING))
      const check = child.watch.checks.get(child.task)
      await asked.promise
      child.observe(busy(WAITING))
      expect(child.watch.checks.get(child.task)).toBe(check)

      child.observe(busy(WAITING), other)
      await child.watch.checks.get(other)
      expect(child.notices.map((notice) => notice.includes("bg_2"))).toEqual([true])

      expect(signal?.aborted).toBe(false)
      jest.advanceTimersByTime(5_000)
      await check
      expect(signal?.aborted).toBe(true)
      expect(child.notices).toHaveLength(1)

      child.world.hangs = undefined
      await child.pass(1, busy(WAITING))
      expect(child.notices.map((notice) => notice.includes("bg_1"))).toEqual([false, true])
    },
  )
})

test("a check that is still open ends with its request when the watch closes, and nothing is told any more", async () => {
  const child = watchChild()
  await child.pass(30, busy(WAITING))
  const asked = Promise.withResolvers<AbortSignal>()
  child.world.hangs = "/message"
  child.world.beforeReply = (request) => asked.resolve(request.signal)
  child.poll(busy(WAITING))
  const signal = await asked.promise
  const check = child.watch.checks.get(child.task)
  child.watch.close()
  await check
  expect(signal.aborted).toBe(true)
  child.world.hangs = undefined
  await child.pass(5, busy(WAITING))
  expect(child.notices).toEqual([])
})

test("what a poll saw of an earlier attempt is not taken for the present one", () => {
  const child = watchChild()
  setSystemTime(START + 40 * MINUTE)
  child.watch.observe({ task: child.task, sessionID: "ses-1", status: busy(WAITING), isCurrent: () => false })
  expect(child.watch.checks.size).toBe(0)
})

describe("a child that goes on while it is checked", () => {
  test.each([
    ["became idle", "unlisted"],
    ["entered a new stage", busy([...WAITING.slice(0, 3), "llm.reasoning"], START + 31 * MINUTE)],
    ["runs a tool", busy(["session.turn", "tool.run"], START + 31 * MINUTE)],
    ["was paused", { type: "idle", paused: { at: START, state: "paused", mode: "soft", source: { kind: "tui" } } }],
    ["cannot be read any more", "unreadable"],
  ])("nothing is told of one that %s", async (_name, statusNow) => {
    const child = watchChild()
    await child.pass(30, busy(WAITING))
    child.world.statusNow = statusNow
    await child.pass(1, busy(WAITING))
    expect(child.prepareNotice).toHaveBeenCalledTimes(1)
    expect(child.notices).toEqual([])
  })
})

describe("a notice that still waits for the parent", () => {
  test("holds while the silence lasts", async () => {
    const child = watchChild()
    await child.pass(31, busy(WAITING))
    child.sleep(60)
    await child.pass(20, busy(WAITING))
    expect(child.notices.map(child.watch.isOutdated)).toEqual([false])
    expect(child.watch.isOutdated("<system-reminder>\n[BACKGROUND TASK PAUSED]")).toBe(false)
  })

  test.each<[string, (child: ReturnType<typeof watchChild>) => void]>([
    ["has new output", ({ task }) => (task.progress = { toolCalls: 2, lastUpdate: new Date() })],
    ["ended", ({ task }) => (task.status = "cancelled")],
    ["was resumed", ({ task }) => (task.runId = "run-2")],
    ["was started on another model", ({ task }) => (task.currentAttemptID = "attempt-2")],
    ["was paused", ({ task }) => (task.pausedAt = Date.now())],
    ["entered a new stage", ({ poll }) => poll(busy(["session.turn", "llm.request"], Date.now()))],
    ["became idle", ({ poll }) => poll({ type: "idle" })],
    ["became idle with open todos", ({ observe, task }) => observe({ type: "idle" }, task, { openWork: true })],
  ])("is outdated once the child %s", async (_name, change) => {
    const child = watchChild()
    await child.pass(31, busy(WAITING))
    change(child)
    expect(child.notices.map(child.watch.isOutdated)).toEqual([true])
  })
})
