import { describe, expect, mock, test } from "bun:test"
import { createOpencodeClient } from "@opencode-ai/sdk"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { getSessionActivityFromClient } from "./session-activity"
import { checkAndInterruptStaleTasks } from "./task-poller"
import type { BackgroundTask } from "./types"

type StaleSweep = Parameters<typeof checkAndInterruptStaleTasks>[0]

const HOUR = 60 * 60 * 1000
const LIMIT = 2 * HOUR
const startedAt = Date.now() - 3 * HOUR

const step = (status: string) => ({
  info: { id: "msg_step", role: "assistant" },
  parts: [{ type: "tool", tool: "bash", state: { status } }],
})
const queuedPrompt = { info: { id: "msg_user", role: "user" }, parts: [{ type: "text", text: "next" }] }

/** The real SDK client on a server that knows one child session, silent since it started. */
function createServer(messages: unknown[] | "unreadable" = []) {
  const aborted: string[] = []
  const client = createOpencodeClient({
    baseUrl: "http://127.0.0.1:1",
    fetch: async (request: Request) => {
      const { pathname } = new URL(request.url)
      if (pathname === "/session/ses-1/abort") {
        aborted.push("ses-1")
        return Response.json(true)
      }
      if (pathname === "/session/ses-1/message") {
        return messages === "unreadable"
          ? Response.json({ name: "UnknownError", data: { message: "database is locked" } }, { status: 500 })
          : Response.json(messages)
      }
      if (pathname === "/session/ses-1")
        return Response.json({ id: "ses-1", time: { created: startedAt, updated: startedAt } })
      return Response.json({ name: "NotFoundError" }, { status: 404 })
    },
  })
  return { client: unsafeTestValue<StaleSweep["client"]>(client), aborted }
}

/** Runs two polls over a child that has been silent for longer than the limit. */
async function pollTwice(
  status: { type: string; stage?: unknown; paused?: unknown; message?: string; attempt?: number },
  messages?: unknown[] | "unreadable",
  withProgress = true,
) {
  const { client, aborted } = createServer(messages)
  const task: BackgroundTask = {
    id: "task-1",
    sessionId: "ses-1",
    parentSessionId: "ses-parent",
    parentMessageId: "msg-1",
    description: "test",
    prompt: "test",
    agent: "explore",
    status: "running",
    startedAt: new Date(startedAt),
    ...(withProgress ? { progress: { toolCalls: 1, lastUpdate: new Date(startedAt) } } : {}),
  }
  const notifyParentSession = mock(async () => {})
  for (let poll = 0; poll < 2; poll++) {
    await checkAndInterruptStaleTasks({
      tasks: [task],
      client,
      config: { staleTimeoutMs: LIMIT, messageStalenessTimeoutMs: LIMIT },
      concurrencyManager: unsafeTestValue<StaleSweep["concurrencyManager"]>({ release: () => {} }),
      notifyParentSession,
      sessionStatuses: { "ses-1": status },
    })
  }
  return { task, aborted, notices: notifyParentSession.mock.calls.length }
}

const stage = (...names: string[]) => ({ path: names.map((name) => ({ name, since: startedAt })) })
const thinking = stage("session.turn", "session.step", "llm.request", "llm.wait")

test("the activity lookup returns the session's time through the real SDK client", async () => {
  expect(await getSessionActivityFromClient(createServer().client, "ses-1")).toEqual({
    type: "activity",
    activity: new Date(startedAt),
  })
})

describe.each([
  ["with progress", true],
  ["without any progress", false],
])("a busy child that is silent for longer than the limit, %s", (_name, withProgress) => {
  test.each([
    ["runs a tool", { stage: stage("session.turn", "llm.request", "tool.run") }, []],
    ["runs a tool beside other work", { stage: { ...thinking, also: [{ name: "tool.run", since: startedAt }] } }, []],
    ["waits for a permission", { stage: stage("session.turn", "tool.run", "permission.wait") }, []],
    ["runs a tool on an opencode without stages", {}, [step("completed"), step("running"), queuedPrompt]],
  ])("is left alone when it %s, and its silence starts again", async (_case, status, messages) => {
    const { task, aborted, notices } = await pollTwice({ type: "busy", ...status }, messages, withProgress)
    expect([task.status, aborted, notices]).toEqual(["running", [], 0])
    expect(Date.now() - (task.progress?.lastUpdate.getTime() ?? 0)).toBeLessThan(HOUR)
  })

  test("is left alone when its messages cannot be read", async () => {
    const { task, aborted } = await pollTwice({ type: "busy" }, "unreadable", withProgress)
    expect([task.status, aborted]).toEqual(["running", []])
  })

  test("is left alone when it is paused", async () => {
    const paused = { at: startedAt, state: "paused", source: { kind: "api" } }
    const { task, aborted } = await pollTwice({ type: "busy", stage: thinking, paused }, [], withProgress)
    expect([task.status, aborted]).toEqual(["running", []])
  })

  test.each([
    ["waits for its model", { stage: thinking }, []],
    ["has only a tool a dead process left in its messages", { stage: thinking }, [step("running")]],
    ["has no open tool on an opencode without stages", {}, [step("completed")]],
    ["left a tool open in an earlier step only", {}, [step("running"), step("completed")]],
  ])("is stopped once when it %s", async (_case, status, messages) => {
    const { task, aborted, notices } = await pollTwice({ type: "busy", ...status }, messages, withProgress)
    expect([task.status, aborted, notices]).toEqual(["cancelled", ["ses-1"], 1])
    expect(task.error).toContain("Stale timeout")
  })

  test("is stopped once when it only retries, and its parent gets the last error", async () => {
    const status = {
      type: "retry",
      attempt: 7,
      message: "Provider is\noverloaded",
      stage: stage("session.turn", "retry.wait"),
    }
    const { task, aborted, notices } = await pollTwice(status, [], withProgress)
    expect([task.status, aborted, notices]).toEqual(["cancelled", ["ses-1"], 1])
    expect(task.error).toContain("Provider is overloaded")
  })
})
