/// <reference types="bun-types" />
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { readChildPause } from "../../features/background-agent/child-pause"
import { BackgroundManager } from "../../features/background-agent/manager"
import { endedEarlyNote, UNFINISHED_STEP_IDLE_MS } from "../../features/background-agent/session-stopped-on-error"
import { handleSubagentCompletionAfter } from "../../hooks/atlas/tool-execute-after-subagent-completion"
import { releaseAllPromptAsyncReservationsForTesting } from "../../shared/prompt-async-gate"
import { __resetTimingConfig, __setTimingConfig } from "./timing"
import type { DelegateTaskArgs } from "./types"
import { executeUnstableAgentTask } from "./unstable-agent-task"

const args: DelegateTaskArgs = {
  description: "paused task",
  prompt: "do it",
  category: "quick",
  load_skills: [],
  run_in_background: false,
}

const PAUSE = { at: 1, state: "paused", mode: "soft", source: { kind: "tui" } }
const USER = { info: { id: "msg_1", role: "user", time: { created: 10 } }, parts: [{ type: "text", text: "Review the diff" }] }
const TOOL_STEP = {
  info: { id: "msg_2", role: "assistant", parentID: "msg_1", finish: "tool-calls", time: { created: 20, completed: 30 } },
  parts: [{ type: "text", text: "Reading the first file" }],
}

/** A child paused after a tool step, then running its next step, then done: by poll number, starting at 1. */
function pausedThenDone(poll: number) {
  const history: unknown[] = [USER, TOOL_STEP]
  if (poll === 5) history.push({ info: { id: "msg_3", role: "assistant", parentID: "msg_1", time: { created: 40 } }, parts: [] })
  if (poll >= 6) {
    history.push({
      info: { id: "msg_3", role: "assistant", parentID: "msg_1", finish: "stop", time: { created: 40, completed: 50 } },
      parts: [{ type: "text", text: "The diff looks right" }],
    })
  }
  return { status: poll <= 4 ? { type: "idle", paused: PAUSE } : { type: "idle" }, history }
}

function monitor(input: {
  readonly status: () => unknown
  readonly messages: (limit: unknown) => unknown[]
  readonly syncPollTimeoutMs?: number
  readonly cancelTask?: () => Promise<boolean>
  readonly settled?: object
}) {
  const task = { id: "bg_paused", sessionId: "ses_paused", description: "paused task", agent: "sisyphus-junior", status: "running", ...input.settled }
  return executeUnstableAgentTask(
    args,
    { sessionID: "ses_parent", messageID: "msg_parent", agent: "sisyphus", abort: new AbortController().signal },
    unsafeTestValue({
      manager: { launch: async () => task, getTask: () => task, cancelTask: input.cancelTask },
      client: {
        session: {
          status: async () => ({ data: { ses_paused: input.status() } }),
          messages: async (request?: { query?: { limit?: unknown } }) => ({ data: input.messages(request?.query?.limit) }),
        },
      },
      ...(input.syncPollTimeoutMs !== undefined && { syncPollTimeoutMs: input.syncPollTimeoutMs }),
    }),
    { sessionID: "ses_parent", messageID: "msg_parent", agent: "sisyphus" },
    "sisyphus-junior",
    undefined,
    undefined,
    "test-model",
  )
}

/** What Atlas makes of a task call's output, in a project without a plan. */
async function seenByAtlas(output: string): Promise<string> {
  const directory = mkdtempSync(join(tmpdir(), "omo-handover-"))
  const toolOutput = { title: "task", output, metadata: {} }
  try {
    await handleSubagentCompletionAfter({
      ctx: unsafeTestValue({ directory, client: { session: { get: async () => ({ data: {} }) } } }),
      pendingTaskRefs: new Map(),
      autoCommit: true,
      getState: () => ({ promptFailureCount: 0 }),
      collectGitDiffStats: () => [],
      formatFileChanges: () => "",
      toolInput: { tool: "task", sessionID: "ses_parent", callID: "call_1" },
      toolOutput,
      metadataSessionId: "ses_paused",
    })
    return toolOutput.output
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

describe("executeUnstableAgentTask with a child that is paused or stopped mid-turn", () => {
  beforeEach(() => {
    __setTimingConfig({ POLL_INTERVAL_MS: 1, MIN_STABILITY_TIME_MS: 0, STABILITY_POLLS_REQUIRED: 1 })
  })

  afterEach(() => {
    __resetTimingConfig()
  })

  test("#given a child paused after a tool step, then running its next step #when it is monitored #then it completes with its answer, read with a limit while it is polled", async () => {
    // given
    let polls = 0
    const limits: unknown[] = []

    // when
    const output = await monitor({
      status: () => pausedThenDone(++polls).status,
      messages: (limit) => {
        limits.push(limit)
        return pausedThenDone(polls).history
      },
    })

    // then
    expect(output).toContain("SUPERVISED TASK COMPLETED")
    expect(output).toContain("The diff looks right")
    expect(polls).toBe(7)
    const polled = limits.slice(0, -1)
    expect(polled).toHaveLength(3)
    expect(polled.every((limit) => typeof limit === "number" && limit > 0)).toBe(true)
  })

  test.each([
    ["a pause a person lifts later", PAUSE, "COMPLETED"],
    ["a pause nothing ends", { at: 1, state: "paused", mode: "soft", source: { kind: "api", client: "parked-child-recovery" }, recovery: "outcome-unknown" }, "CONTINUES IN THE BACKGROUND"],
  ])("#given a child in %s for longer than the limit, but not than it may hold the parent #when it is monitored #then only a final pause uses the limit up, and the handover says who paused it", async (_name, paused, outcome) => {
    // given
    const originalDateNow = Date.now
    let currentTime = 0
    Date.now = () => currentTime
    let polls = 0
    const status = { type: "idle", paused }

    try {
      // when
      const output = await monitor({
        status: () => {
          currentTime += 10_000
          return ++polls <= 10 ? status : { type: "idle" }
        },
        messages: () => [USER, { ...TOOL_STEP, info: { ...TOOL_STEP.info, finish: "stop" } }],
        syncPollTimeoutMs: 60_000,
      })

      // then
      expect(output).toContain(`SUPERVISED TASK ${outcome}`)
      expect(output.includes(readChildPause(status)?.by ?? "no pause was read")).toBe(outcome !== "COMPLETED")
    } finally {
      Date.now = originalDateNow
    }
  })

  const paused = (at: number) => ({ type: "idle", paused: { ...PAUSE, at } })
  test.each([
    ["one pause of over 2 minutes", (poll: number) => (poll <= 40 ? paused(1) : { type: "idle" }), true],
    ["two shorter pauses with a step between them", (poll: number) => (poll === 11 ? { type: "busy" } : poll <= 21 ? paused(poll < 11 ? 1 : 2) : { type: "idle" }), false],
    ["two shorter pauses with no poll between them", (poll: number) => (poll <= 20 ? paused(poll <= 10 ? 1 : 2) : { type: "idle" }), false],
  ] as const)("#given a child in %s #when it is monitored #then the parent is let go only once one pause has held it for 2 minutes, and the task goes on", async (_name, statusAt, handedOver) => {
    // given
    const originalDateNow = Date.now
    let currentTime = 0
    Date.now = () => currentTime
    let polls = 0
    let cancelled = 0

    try {
      // when
      const output = await monitor({
        status: () => {
          currentTime += 10_000
          return statusAt(++polls)
        },
        messages: () => [USER, { ...TOOL_STEP, info: { ...TOOL_STEP.info, finish: "stop" } }],
        cancelTask: async () => (++cancelled, true),
      })

      // then
      expect(cancelled).toBe(0)
      expect(output.includes("SUPERVISED TASK COMPLETED")).toBe(!handedOver)
      expect(output.includes("Reading the first file")).toBe(!handedOver)
      expect(output.includes(readChildPause(paused(1))?.by ?? "no pause was read")).toBe(handedOver)
      if (handedOver) {
        expect(currentTime).toBe(10_000 + 120_000)
        expect(output).toContain('background_output(task_id="bg_paused"')
        expect(output).not.toMatch(/SUPERVISED TASK (FAILED|TIMED OUT|STOPPED)|background_cancel/)
        // Atlas presents finished work as such; this is none.
        expect(await seenByAtlas(output)).toBe(output)
      }
    } finally {
      Date.now = originalDateNow
    }
  })

  test("#given the parent was let go of a paused child #when the pause ends and the child answers #then the background manager reports that answer to the parent", async () => {
    // given
    __setTimingConfig({ WAIT_FOR_SESSION_INTERVAL_MS: 1 })
    const originalDateNow = Date.now
    let currentTime = originalDateNow()
    Date.now = () => currentTime
    // The prompt is there from the start: polls before it is sent must not take an empty, idle child for a finished one.
    const history: unknown[] = [USER]
    let status: unknown = { type: "idle" }
    const session = {
      get: async ({ path: { id } }: { path: { id: string } }) => ({
        data: { id, directory: tmpdir(), ...(id === "ses_paused" && { parentID: "ses_parent" }) },
      }),
      create: async () => ({ data: { id: "ses_paused" } }),
      status: async () => {
        // Only the pause takes time, so it does not matter how many polls come before the prompt is sent.
        if (readChildPause(status)) currentTime += 10_000
        return { data: { ses_paused: status } }
      },
      messages: async () => ({ data: [...history] }),
      todo: async () => ({ data: [] }),
      promptAsync: async () => {
        history.push(TOOL_STEP)
        status = paused(1)
        return {}
      },
      abort: async () => ({}),
    }
    const client = unsafeTestValue<never>({ session })
    const manager = new BackgroundManager({ pluginContext: unsafeTestValue({ client, directory: tmpdir() }) })
    const completed = Promise.withResolvers<string>()
    manager["queuePendingParentWake"] = (_parent: string, notification: string) => {
      if (notification.includes("\nstatus: completed\n")) completed.resolve(notification)
    }

    try {
      const output = await executeUnstableAgentTask(
        args,
        { sessionID: "ses_parent", messageID: "msg_parent", agent: "sisyphus", abort: new AbortController().signal },
        unsafeTestValue({ manager, client }),
        { sessionID: "ses_parent", messageID: "msg_parent", agent: "sisyphus" },
        "sisyphus-junior",
        undefined,
        undefined,
        "test-model",
      )
      const [task] = manager.getTasksByParentSession("ses_parent")
      expect(output).toContain(`background_output(task_id="${task?.id}"`)
      expect(task?.status).toBe("running")

      // when
      status = { type: "idle" }
      history.push({
        info: { id: "msg_3", role: "assistant", parentID: "msg_1", finish: "stop", time: { created: 40, completed: 50 } },
        parts: [{ type: "text", text: "The diff looks right" }],
      })
      await manager["pollRunningTasks"].call(manager)

      // then
      const notice = await completed.promise
      expect(notice).toContain(`\nid: ${task?.id}\n`)
      expect(notice).toContain("The diff looks right")
    } finally {
      Date.now = originalDateNow
      await manager.shutdown()
      releaseAllPromptAsyncReservationsForTesting()
    }
  })

  test("#given a child unpaused with an unanswered prompt after an earlier answer #when it is monitored #then it completes with the answer to that prompt", async () => {
    // given
    let polls = 0
    const answered = {
      info: { id: "msg_2", role: "assistant", parentID: "msg_1", finish: "stop", time: { created: 20, completed: 30 } },
      parts: [{ type: "text", text: "The first answer" }],
    }
    const next = { info: { id: "msg_3", role: "user", time: { created: 40 } }, parts: [{ type: "text", text: "And the tests?" }] }
    const second = {
      info: { id: "msg_4", role: "assistant", parentID: "msg_3", finish: "stop", time: { created: 50, completed: 60 } },
      parts: [{ type: "text", text: "The tests pass" }],
    }

    // when
    const output = await monitor({
      status: () => (++polls, { type: "idle" }),
      messages: () => (polls <= 3 ? [USER, answered, next] : [USER, answered, next, second]),
    })

    // then
    expect(output).toContain("SUPERVISED TASK COMPLETED SUCCESSFULLY")
    expect(output).toContain("The tests pass")
  })

  test("#given a person ended the child's turn at a tool-calls step #when it is monitored #then its partial text comes back at once, not as a success", async () => {
    // given
    let polls = 0
    const step = { ...TOOL_STEP, info: { ...TOOL_STEP.info, ended: "reject" } }

    // when
    const output = await monitor({ status: () => (++polls, { type: "idle" }), messages: () => [USER, step] })

    // then
    expect(polls).toBe(2)
    expect(output).not.toContain("SUPERVISED TASK COMPLETED SUCCESSFULLY")
    expect(output).toContain("Reading the first file")
    expect(output).toContain("ses_paused")
    // Atlas presents finished work as such; this is none.
    expect(await seenByAtlas(output)).toBe(output)
  })

  test("#given the manager already settled a child a person stopped #when it is monitored #then its partial text comes back, not a failure", async () => {
    // when
    const step = { ...TOOL_STEP, info: { ...TOOL_STEP.info, ended: "cancel" } }
    const output = await monitor({ status: () => ({ type: "idle" }), messages: () => [USER, step], settled: { status: "cancelled", stoppedByPerson: true } })

    // then
    expect(output).not.toContain("SUPERVISED TASK FAILED")
    expect(output).toContain(endedEarlyNote("cancel"))
    expect(output).toContain("Reading the first file")
  })

  test("#given a child that finished and quotes the note about a person's end #when it is monitored #then Atlas asks to verify its work", async () => {
    // given
    const note = endedEarlyNote("cancel")
    const answer = {
      info: { id: "msg_2", role: "assistant", parentID: "msg_1", finish: "stop", time: { created: 20, completed: 30 } },
      parts: [{ type: "text", text: `${note}\n\n---\n\n${note}` }],
    }

    // when
    const output = await monitor({ status: () => ({ type: "idle" }), messages: () => [USER, answer] })

    // then
    expect(output).toContain("SUPERVISED TASK COMPLETED SUCCESSFULLY")
    expect(await seenByAtlas(output)).not.toBe(output)
  })

  test("#given a limit no longer than the bound #when the child stays idle on a tool-calls step until it runs out #then its partial text comes back, not a timeout", async () => {
    // given
    const originalDateNow = Date.now
    let currentTime = 0
    Date.now = () => (currentTime += 1_000)

    try {
      // when
      const output = await monitor({ status: () => ({ type: "idle" }), messages: () => [USER, TOOL_STEP], syncPollTimeoutMs: UNFINISHED_STEP_IDLE_MS })

      // then
      expect(output).not.toContain("SUPERVISED TASK TIMED OUT")
      expect(output).not.toContain("SUPERVISED TASK COMPLETED SUCCESSFULLY")
      expect(output).toContain("Reading the first file")
    } finally {
      Date.now = originalDateNow
    }
  })

  test.each([
    ["the default limit", undefined],
    ["a limit of 0", 0],
  ] as const)("#given a child that stays idle on a tool-calls step, with %s #when it is monitored #then it returns its partial text, not as a success, once that step has stayed the same for the bound, not before", async (_name, syncPollTimeoutMs) => {
    // given
    const originalDateNow = Date.now
    let currentTime = 0
    Date.now = () => (currentTime += 1_000)
    const polledAt: number[] = []

    try {
      // when
      const output = await monitor({
        status: () => ({ type: "idle" }),
        messages: (limit) => {
          if (limit !== undefined) polledAt.push(currentTime)
          return [USER, TOOL_STEP]
        },
        ...(syncPollTimeoutMs !== undefined && { syncPollTimeoutMs }),
      })

      // then
      expect(output).not.toContain("SUPERVISED TASK COMPLETED SUCCESSFULLY")
      expect(output).toContain("Reading the first file")
      const waited = (polledAt.at(-1) ?? 0) - (polledAt[0] ?? 0)
      expect(waited).toBeGreaterThanOrEqual(UNFINISHED_STEP_IDLE_MS)
      expect(waited).toBeLessThan(UNFINISHED_STEP_IDLE_MS + 10_000)
    } finally {
      Date.now = originalDateNow
    }
  })
})
