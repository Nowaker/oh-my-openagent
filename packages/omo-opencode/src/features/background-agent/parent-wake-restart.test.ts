/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { hostname, tmpdir } from "node:os"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { TaskRunStore } from "../running-jobs/task-run-store"
import { buildBackgroundTaskNotificationText } from "./background-task-notification-template"
import type { OpencodeClient } from "./opencode-client"
import { identifyRunWakePart, runWakePromptPart, terminalRunIDs } from "./parent-wake-run-notice"
import type { ParentWakeSessionMessage } from "./parent-wake-session-message"
import { TaskRunRecovery } from "./task-run-recovery"
import type { BackgroundTask } from "./types"

const PAGE = 512
/** A process that no longer runs on this host, so the next owner may take its runs over. */
const deadOwner = () => ({ owner: { id: randomUUID(), hostname: hostname(), port: 1 }, ownerProcess: { pid: 2 ** 22 - 1, start: "gone" } })
const liveOwner = () => ({ owner: { id: randomUUID(), hostname: hostname(), port: 1 } })

/** A parent of several pages with one run that finished under a process that has since ended. */
function parentAfterRestart(reformat = (text: string) => text) {
  const parent = `ses_${randomUUID()}`
  const base = Date.now() - 1_500 * 1_000
  const history: ParentWakeSessionMessage[] = Array.from({ length: 1_500 }, (_, index) => {
    const created = base + index * 1_000
    return index % 2 === 0
      ? { info: { id: `msg_${index}`, role: "user", time: { created } }, parts: [{ id: `prt_${index}`, type: "text", text: "go on" }] }
      : { info: { id: `msg_${index}`, role: "assistant", parentID: `msg_${index - 1}`, finish: "stop", time: { created, completed: created + 500 } },
        parts: [{ id: `prt_${index}`, type: "text", text: "done" }] }
  })
  const task: BackgroundTask & { runId: string } = { id: "bg_run", runId: randomUUID(), parentSessionId: parent, parentMessageId: "msg_0",
    agent: "explore", description: "quotes a `[vibeterm_metadata]` block", prompt: "Read", status: "completed", startedAt: new Date(base + 100_000) }
  const notice = buildBackgroundTaskNotificationText({ task, duration: "1s", statusText: "COMPLETED", allComplete: true, remainingCount: 0 })
  const serving = { failAfter: Infinity, pages: 0 }
  const messages = async ({ query }: { query: { limit?: number; before?: string } }) => {
    if (++serving.pages > serving.failAfter) throw new Error("the process ended here")
    const end = query.before === undefined ? history.length : history.findIndex((row) => row.info?.id === query.before)
    const start = Math.max(0, end - (query.limit ?? PAGE))
    return { data: structuredClone(history.slice(start, end)), response: { headers: new Headers(start > 0 ? { "x-next-cursor": history[start]?.info?.id ?? "" } : {}) } }
  }
  const sent: string[][] = []
  const posts: string[] = []
  /** What OpenCode stores when a notice reaches the parent. */
  const store = (text: string, noReply = false) => {
    const part = runWakePromptPart(identifyRunWakePart(parent, text), noReply)
    history.push({ info: { id: "msg_notice", role: "user", time: { created: Date.now() } }, parts: [{ ...part, text: reformat(part.text), id: "prt_notice" }] })
  }
  /** The same at an older row, answered by the row after it. */
  const storeAt = (at: number, text = notice) => {
    const part = runWakePromptPart(identifyRunWakePart(parent, text), false)
    history[at] = { ...history[at], parts: [{ ...part, id: "prt_notice" }] }
  }
  const edit = (at: number, from: string, to: string) => {
    const part = history[at]?.parts?.[0]
    if (!part?.text?.includes(from)) throw new Error("fixture notice missing")
    history[at] = { ...history[at], parts: [{ ...part, text: part.text.replace(from, to) }] }
  }
  const answer = () => history.push({ info: { id: "msg_answer", role: "assistant", parentID: "msg_notice", finish: "stop",
    time: { created: Date.now() + 1, completed: Date.now() + 2 } }, parts: [{ id: "prt_answer", type: "text", text: "Read it." }] })
  const open = (owner: ReturnType<typeof deadOwner> | ReturnType<typeof liveOwner>) => new TaskRunRecovery({
    client: unsafeTestValue<OpencodeClient>({ session: { messages, status: async () => ({ data: {} }), get: async () => ({ data: { id: parent, time: {}, metadata: {} } }),
      _client: { post: async ({ url }: { url: string }) => { posts.push(url); return {} } } } }),
    directory: tmpdir(), ownerIdentity: async () => owner, hasPendingWake: () => false,
    owesRun: () => sent.length > 0 && !history.some((row) => row.info?.id === "msg_notice"),
    queue: async (_sessionID, text) => { sent.push([...terminalRunIDs(text)]) } })
  const first = deadOwner()
  const before = open(first)
  before.start(task, first)
  before.terminal(task, { notification: notice, shouldReply: true })
  const records = () => new TaskRunStore().list(parent).map(({ runId }) => runId)
  const clean = () => new TaskRunStore().remove(parent, task.runId)
  return { task, notice, history, serving, sent, posts, before, open, store, storeAt, edit, answer, records, clean }
}

describe("a restart between a run's end and its parent's answer", () => {
  test.each([["as sent", (text: string) => text], ["with blank lines around a quoted tag", (text: string) => text.replaceAll(" `[vibeterm_metadata]", " `\n\n[vibeterm_metadata]")]])(
    "#given the notice was stored %s and not answered #when the next process recovers #then it is neither sent again nor forgotten", async (_form, reformat) => {
      const run = parentAfterRestart(reformat)
      run.store(run.notice)
      run.before.close()
      const after = run.open(liveOwner())
      try {
        await after.recover(run.task.parentSessionId ?? "")
        expect(run.sent).toEqual([])
        expect(run.records()).toEqual([run.task.runId])
        expect(after.listHolds()).toHaveLength(1)

        run.answer()
        await after.recover(run.task.parentSessionId ?? "")
        expect(run.sent).toEqual([])
        expect(run.records()).toEqual([])
      } finally {
        after.close()
        run.clean()
      }
    })

  test("#given the process ended before the notice reached the parent #when the next one recovers twice #then it is sent once", async () => {
    const run = parentAfterRestart()
    run.before.close()
    const after = run.open(liveOwner())
    try {
      await after.recover(run.task.parentSessionId ?? "")
      await after.recover(run.task.parentSessionId ?? "")
      expect(run.sent).toEqual([[run.task.runId]])
      expect(run.records()).toEqual([run.task.runId])

      run.store(run.notice)
      run.answer()
      await after.recover(run.task.parentSessionId ?? "")
      expect(run.sent).toHaveLength(1)
      expect(run.records()).toEqual([])
    } finally {
      after.close()
      run.clean()
    }
  })

  test.each([
    { change: "kept", sent: 0, left: 0 },
    { change: "edited", sent: 0, left: 1 },
    { change: "removed", sent: 1, left: 1 },
  ])("#given the process ended after the newest page and the older notice was then $change #when the next one recovers #then it decides from the rows of now", async ({ change, sent, left }) => {
    const run = parentAfterRestart()
    run.storeAt(300)
    run.serving.failAfter = 1
    await run.before.recover(run.task.parentSessionId ?? "")
    expect(run.sent).toEqual([])
    expect(run.records()).toEqual([run.task.runId])
    run.before.close()
    if (change === "edited") run.edit(300, "COMPLETED", "CANCELLED")
    if (change === "removed") run.history.splice(300, 2)
    run.serving.failAfter = Infinity
    const after = run.open(liveOwner())
    try {
      await after.recover(run.task.parentSessionId ?? "")
      await after.recover(run.task.parentSessionId ?? "")
      expect(run.sent).toHaveLength(sent)
      expect(run.records()).toHaveLength(left)
    } finally {
      after.close()
      run.clean()
    }
  })

  test("#given a group's stored notice that was edited but still names the run #when the next process recovers #then the run's own result is sent", async () => {
    const run = parentAfterRestart()
    run.storeAt(300, run.notice.replace("</system-reminder>", "- another member\n</system-reminder>"))
    run.edit(300, "another member", "")
    run.before.close()
    const after = run.open(liveOwner())
    try {
      await after.recover(run.task.parentSessionId ?? "")
      expect(run.sent).toEqual([[run.task.runId]])
    } finally {
      after.close()
      run.clean()
    }
  })
})

describe("a run's record after a person stopped the parent", () => {
  /** The notice was stored in a turn that a person then stopped. */
  const stoppedParent = (noReply: boolean) => {
    const run = parentAfterRestart()
    run.store(run.notice, noReply)
    const now = Date.now()
    run.history.splice(-1, 0, { info: { id: "msg_stopped", role: "assistant", parentID: "msg_1498", time: { created: now - 1_000, completed: now + 1_000 },
      error: { name: "MessageAbortedError", data: { cause: "cancel", requester: "tui" } } }, parts: [] })
    return run
  }

  test.each(["the same process", "the next process"])("%s sends no reminder of a stored result until a later turn failed to read it", async (by) => {
    const run = stoppedParent(true)
    if (by === "the next process") run.before.close()
    const recovery = by === "the next process" ? run.open(liveOwner()) : run.before
    try {
      await recovery.recover(run.task.parentSessionId ?? "")
      expect(run.sent).toEqual([])
      expect(run.records()).toEqual([run.task.runId])

      const now = Date.now()
      run.history.push({ info: { id: "msg_next", role: "user", time: { created: now + 2_000 } }, parts: [{ id: "prt_next", type: "text", text: "and now this" }] },
        { info: { id: "msg_failed", role: "assistant", parentID: "msg_next", error: { name: "APIError" }, time: { created: now + 2_001, completed: now + 2_002 } }, parts: [] })
      await recovery.recover(run.task.parentSessionId ?? "")
      expect(run.sent).toEqual([[run.task.runId]])
    } finally {
      recovery.close()
      run.clean()
    }
  })

  test("the next process does not start the turn of a result that was stored before the Stop", async () => {
    const run = stoppedParent(false)
    run.before.close()
    const after = run.open(liveOwner())
    try {
      await after.recover(run.task.parentSessionId ?? "")
      expect(run.posts).toEqual([])
      expect(run.sent).toEqual([])
    } finally {
      after.close()
      run.clean()
    }
  })

  test.each([[true, 1], [false, 0]] as const)("a result that an undo took back with the stopped turn: let go by its queue %p, sent %i times", async (letGo, times) => {
    const run = stoppedParent(true)
    const parent = run.task.parentSessionId ?? ""
    try {
      if (letGo) run.before.letGo(parent, [run.task.runId])
      await run.before.recover(parent)
      expect(run.sent).toEqual([])

      run.history.splice(-2)
      await run.before.recover(parent)
      await run.before.recover(parent)
      expect(run.sent).toHaveLength(times)
      expect(run.records()).toEqual([run.task.runId])
    } finally {
      run.before.close()
      run.clean()
    }
  })

  test("a person's message starts the checks for a result that was let go again after they had run out", async () => {
    const run = stoppedParent(true)
    const parent = run.task.parentSessionId ?? ""
    try {
      run.before.letGo(parent, [run.task.runId])
      run.before["retries"].set(parent, 24)
      clearTimeout(run.before["timers"].get(parent))
      run.before["timers"].delete(parent)
      await run.before.recover(parent)
      expect(run.sent).toEqual([])
      expect(run.before["timers"].has(parent)).toBe(true)
    } finally {
      run.before.close()
      run.clean()
    }
  })
})
