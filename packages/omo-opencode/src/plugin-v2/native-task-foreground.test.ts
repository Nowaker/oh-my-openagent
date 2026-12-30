/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test"
import { CallID } from "@opencode/plugin/promise/tool"
import { nativeSubagentResult } from "./native-task-arguments"
import { createNativeTaskRuntime } from "./native-task-runtime"
import { createNativeTaskFixture, type NativeTaskFixture } from "./native-task-test-fixture"
import type { NativeMessage, NativeSession, NativeTaskDependencies } from "./native-task-types"
import { NativeTaskError } from "./native-task-types"

// An engine that runs every subagent in the background answers a foreground launch with a running receipt.
const foreground = { subagent_type: "worker", prompt: "work", run_in_background: false }
const child = "ses_child_1"
const parent = "ses_parent"

const answer = (text: string, error?: string): NativeMessage => ({
  id: "msg_answer",
  type: "assistant",
  agent: "worker",
  model: { id: "chat", providerID: "provider" },
  time: { created: 3, completed: 4 },
  content: text ? [{ type: "text", text }] : [],
  ...(error ? { error: { type: "unknown", message: error } } : { finish: "stop" }),
})
type Tool = Extract<Extract<NativeMessage, { type: "assistant" }>["content"][number], { type: "tool" }>
/** What the engine stores as the parent's call result, after the call returned. */
const storeResult = (fixture: NativeTaskFixture, state: Tool["state"]) =>
  fixture.messages.get(parent)?.push({
    id: "msg_parent",
    type: "assistant",
    agent: "worker",
    model: { id: "chat", providerID: "provider" },
    time: { created: 2 },
    content: [{ type: "tool", id: "call_parent", name: "task", time: { created: 2 }, state }],
  })
const completed = (status: "completed" | "running"): Tool["state"] => ({
  status: "completed",
  input: {},
  content: [{ type: "text", text: "result" }],
  metadata: { status },
})
const failed = (type: string): Tool["state"] => ({ status: "error", input: {}, error: { type, message: "failed" } })

const debts = (fixture: NativeTaskFixture) => [...fixture.storage.values()] as { readonly notice: string }[]
const step = (fixture: NativeTaskFixture, sessionID = child) =>
  fixture.applyContext({ sessionID, options: {} } as Parameters<NativeTaskFixture["applyContext"]>[0])
const update = (fixture: NativeTaskFixture, sessionID: string, change: Partial<NativeSession>) => {
  const session = fixture.sessions.get(sessionID)
  if (!session) throw new Error(`Missing ${sessionID}`)
  fixture.sessions.set(sessionID, { ...session, ...change })
}
const until = (signal: AbortSignal | undefined) =>
  new Promise<never>((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason)))
/** Lets a reporter finish its attempt: the fixture answers in microtasks, which all run before the next macrotask. */
const attempted = () => new Promise<void>((resolve) => setImmediate(resolve))
/** The next engine loads the bridge anew over the same sessions and storage. */
const restart = async (fixture: NativeTaskFixture, dependencies?: NativeTaskDependencies) => {
  await fixture.runtime.cleanup()
  const runtime = createNativeTaskRuntime(fixture.ctx, dependencies)
  runtime.bindManagers(fixture.bindings.config, fixture.bindings.managers)
  runtime.bindTools(fixture.bindings.tools)
  await runtime.install()
  return runtime
}

describe("foreground task on a background-only engine", () => {
  test("waits for the child, returns its answer once and owes a notice until that answer is stored", async () => {
    const fixture = await createNativeTaskFixture({
      status: "running",
      onWait: async (current, _signal, settle) => {
        current.messages.push(answer("the child's answer"))
        settle("succeeded")
      },
    })
    try {
      const result = await fixture.call("task", foreground)
      expect(nativeSubagentResult.parse(result.output)).toEqual({
        sessionID: child,
        status: "completed",
        output: "the child's answer",
      })
      expect(result.content).toContain('state="completed">\nthe child\'s answer\n</subagent>')
      expect(result.metadata).toMatchObject({ status: "completed", backgroundTaskId: `bg_${child}` })
      // Neither the engine nor the bridge may report the same answer again.
      expect(fixture.launches[0]).toMatchObject({ background: false, notice: "none" })
      expect(debts(fixture)).toHaveLength(1)
      const stored = fixture.trace.findIndex((entry) => entry.startsWith("storage.set:"))
      expect(stored).toBeGreaterThan(-1)
      expect(stored).toBeLessThan(fixture.trace.indexOf(`native.admitted:${child}`))
      storeResult(fixture, completed("completed"))
      await step(fixture, parent)
      expect(debts(fixture)).toEqual([])
      expect(fixture.notices).toEqual([])
    } finally {
      await fixture.close()
    }
  })

  test("reports an answer the engine did not store as the call's result", async () => {
    const cleared = Promise.withResolvers<void>()
    const fixture = await createNativeTaskFixture({
      status: "running",
      onWait: async (current, _signal, settle) => {
        current.messages.push(answer("lost answer"))
        settle("succeeded")
      },
      onStorageRemove: () => cleared.resolve(),
    })
    try {
      await fixture.call("task", foreground)
      storeResult(fixture, failed("aborted"))
      await step(fixture, parent)
      await cleared.promise
      expect(fixture.notices).toHaveLength(1)
      expect(fixture.notices[0]?.text).toContain("lost answer")
    } finally {
      await fixture.close()
    }
  })

  test("returns an answer that arrives within the handoff time once", async () => {
    const fixture = await createNativeTaskFixture({
      status: "running",
      foregroundHandoffMs: 600_000,
      onWait: async (current, _signal, settle) => {
        current.messages.push(answer("quick answer"))
        settle("succeeded")
      },
    })
    try {
      const result = await fixture.call("task", foreground)
      expect(nativeSubagentResult.parse(result.output).output).toBe("quick answer")
      expect(fixture.launches[0]?.notice).toBe("none")
      storeResult(fixture, completed("completed"))
      await step(fixture, parent)
      expect(debts(fixture)).toEqual([])
      expect(fixture.notices).toEqual([])
    } finally {
      await fixture.close()
    }
  })

  test("leaves a background task running and its notice to the engine", async () => {
    const fixture = await createNativeTaskFixture({ status: "running" })
    try {
      const result = await fixture.call("task", { ...foreground, run_in_background: true })
      expect(nativeSubagentResult.parse(result.output).status).toBe("running")
      expect(fixture.launches[0]?.notice).toBeUndefined()
      expect(debts(fixture)).toEqual([])
      expect(fixture.trace).not.toContain("native.wait")
    } finally {
      await fixture.close()
    }
  })

  test.each([
    { outcome: "failed" as const, message: "provider exploded" },
    { outcome: "interrupted" as const, message: "Subagent cancelled" },
  ])("reports a child that ends $outcome as a failure", async ({ outcome, message }) => {
    const fixture = await createNativeTaskFixture({
      status: "running",
      onWait: async (current, _signal, settle) => {
        current.messages.push(answer("", "provider exploded"))
        settle(outcome)
      },
    })
    try {
      await expect(fixture.call("task", foreground)).rejects.toThrow(message)
      storeResult(fixture, failed("unknown"))
      await step(fixture, parent)
      expect(debts(fixture)).toEqual([])
      expect(fixture.notices).toEqual([])
    } finally {
      await fixture.close()
    }
  })

  test.each([
    { name: "while waiting", launching: false },
    { name: "while launching", launching: true },
  ])("cancels the child when the user stops the caller $name, without a notice", async ({ launching }) => {
    const caller = new AbortController()
    const cleared = Promise.withResolvers<void>()
    const stop = async () => {
      caller.abort(new Error("caller stopped"))
      caller.signal.throwIfAborted()
    }
    const fixture = await createNativeTaskFixture({
      status: "running",
      signal: caller.signal,
      ...(launching ? { beforeNativeResult: stop } : { onWait: stop }),
      onStorageRemove: () => cleared.resolve(),
    })
    try {
      await expect(fixture.call("task", foreground)).rejects.toThrow("caller stopped")
      fixture.publish({ type: "session.execution.interrupted", data: { sessionID: parent, reason: "user" } })
      await cleared.promise
      expect(fixture.sessions.get(child)?.outcome).toBe("interrupted")
      expect(debts(fixture)).toEqual([])
      expect(fixture.notices).toEqual([])
    } finally {
      await fixture.close()
    }
  })

  test("keeps the child of a call that was aborted without a stop and reports its end", async () => {
    const caller = new AbortController()
    const cleared = Promise.withResolvers<void>()
    const fixture = await createNativeTaskFixture({
      status: "running",
      signal: caller.signal,
      dependencies: { foregroundTiming: { stopConfirmationMs: 1 } },
      onWait: async (current, _signal, settle) => {
        if (!caller.signal.aborted) {
          caller.abort(new Error("location reloaded"))
          caller.signal.throwIfAborted()
        }
        current.messages.push(answer("answer after the reload"))
        settle("succeeded")
      },
      onStorageRemove: () => cleared.resolve(),
    })
    try {
      await expect(fixture.call("task", foreground)).rejects.toThrow("location reloaded")
      await cleared.promise
      expect(fixture.trace).not.toContain(`native.cancelled:${child}`)
      expect(fixture.notices).toHaveLength(1)
      expect(fixture.notices[0]?.text).toContain("answer after the reload")
    } finally {
      await fixture.close()
    }
  })

  test("survives an engine shutdown and reports the child once it finishes", async () => {
    const caller = new AbortController()
    const closed = Promise.withResolvers<void>()
    const cleared = Promise.withResolvers<void>()
    let resumed = false
    const fixture = await createNativeTaskFixture({
      status: "running",
      signal: caller.signal,
      onWait: async (current, _signal, settle) => {
        if (!caller.signal.aborted) {
          caller.abort(new Error("engine closing"))
          caller.signal.throwIfAborted()
        }
        // Until the next engine continues the child, a wait returns at once and finds no outcome.
        if (!resumed) return
        current.messages.push(answer("answer after the restart"))
        settle("succeeded")
      },
      onEventsClosed: () => closed.resolve(),
      onStorageRemove: () => cleared.resolve(),
    })
    let restarted: Awaited<ReturnType<typeof restart>> | undefined
    try {
      await expect(fixture.call("task", foreground)).rejects.toThrow("engine closing")
      fixture.publish({ type: "session.execution.interrupted", data: { sessionID: parent, reason: "shutdown" } })
      await closed.promise
      const owed = debts(fixture)[0]?.notice
      expect(owed).toStartWith("msg_")
      restarted = await restart(fixture)
      resumed = true
      await step(fixture)
      await cleared.promise
      expect(fixture.trace).not.toContain(`native.cancelled:${child}`)
      expect(fixture.notices).toHaveLength(1)
      expect(fixture.notices[0]).toMatchObject({
        id: owed,
        sessionID: parent,
        text: expect.stringContaining("answer after the restart"),
        metadata: { source: "subagent", childID: child, state: "completed" },
      })
    } finally {
      await restarted?.cleanup()
      await fixture.close()
    }
  })

  test.each([
    { name: "reports a finished child whose answer was not stored", state: undefined, notices: 1 },
    { name: "reports a finished child whose call was cut short", state: failed("aborted"), notices: 1 },
    { name: "reports a finished child whose call had handed it over", state: completed("running"), notices: 1 },
    { name: "does not repeat an answer that was stored", state: completed("completed"), notices: 0 },
  ])("after a crash $name", async ({ state, notices }) => {
    const cleared = Promise.withResolvers<void>()
    const fixture = await createNativeTaskFixture({
      status: "running",
      onWait: async (current, _signal, settle) => {
        if (current.session.outcome) return
        current.messages.push(answer("answer before the crash"))
        settle("succeeded")
      },
      onStorageRemove: () => cleared.resolve(),
    })
    let restarted: Awaited<ReturnType<typeof restart>> | undefined
    try {
      await fixture.call("task", foreground)
      const owed = debts(fixture)[0]?.notice
      if (state) storeResult(fixture, state)
      restarted = await restart(fixture)
      await cleared.promise
      expect(fixture.notices).toHaveLength(notices)
      if (notices)
        expect(fixture.notices[0]).toMatchObject({ id: owed, text: expect.stringContaining("before the crash") })
      expect(debts(fixture)).toEqual([])
    } finally {
      await restarted?.cleanup()
      await fixture.close()
    }
  })

  test.each<{
    name: string
    state: Tool["state"] | undefined
    change: (fixture: NativeTaskFixture) => void
    kept: boolean
  }>([
    { name: "is dropped once the call is stored as ended", state: failed("aborted"), change: () => {}, kept: false },
    { name: "is kept while the call's result is unknown", state: undefined, change: () => {}, kept: true },
    {
      name: "is kept while the launch may still be under way",
      state: { status: "running", input: {}, metadata: {} },
      change: () => {},
      kept: true,
    },
    {
      name: "is kept when the child was admitted but has not started",
      state: failed("aborted"),
      change: (fixture) =>
        update(fixture, child, { metadata: { ...fixture.sessions.get(child)?.metadata, subagentNotice: "none" } }),
      kept: true,
    },
    {
      name: "is kept when the child's messages can't be read",
      state: failed("aborted"),
      change: (fixture) => {
        const read = fixture.ctx.session.messages
        let refused = false
        Object.assign(fixture.ctx.session, {
          messages: async (input: Parameters<NonNullable<typeof read>>[0]) => {
            if (input.sessionID === child && !refused) {
              refused = true
              throw new Error("database is locked")
            }
            return read?.(input)
          },
        })
      },
      kept: true,
    },
  ])("the debt of a child without messages $name", async ({ state, change, kept }) => {
    const caller = new AbortController()
    const closed = Promise.withResolvers<void>()
    const cleared = Promise.withResolvers<void>()
    const fixture = await createNativeTaskFixture({
      status: "running",
      signal: caller.signal,
      beforeAdmission: async () => {
        caller.abort(new Error("engine closing"))
        caller.signal.throwIfAborted()
      },
      onEventsClosed: () => closed.resolve(),
      onStorageRemove: () => cleared.resolve(),
    })
    let restarted: Awaited<ReturnType<typeof restart>> | undefined
    try {
      await expect(fixture.call("task", foreground)).rejects.toThrow("engine closing")
      fixture.publish({ type: "session.execution.interrupted", data: { sessionID: parent, reason: "shutdown" } })
      await closed.promise
      await attempted()
      expect(fixture.messages.get(child)).toEqual([])
      if (state) storeResult(fixture, state)
      change(fixture)
      restarted = await restart(fixture, { foregroundTiming: { reportRetryMs: [] } })
      await attempted()
      expect(debts(fixture)).toHaveLength(kept ? 1 : 0)
      expect(fixture.notices).toEqual([])
      if (!kept) return
      // A kept debt still reports the child if it runs after all.
      fixture.messages.get(child)?.push(answer("answer after all"))
      update(fixture, child, { outcome: "succeeded" })
      await step(fixture)
      await cleared.promise
      expect(fixture.notices).toHaveLength(1)
      expect(fixture.notices[0]?.text).toContain("answer after all")
    } finally {
      await restarted?.cleanup()
      await fixture.close()
    }
  })

  test("leaves the debts of a parent that lives elsewhere to the bridge there", async () => {
    const fixture = await createNativeTaskFixture({
      status: "running",
      onWait: async (_child, _signal, settle) => settle("succeeded"),
    })
    let restarted: Awaited<ReturnType<typeof restart>> | undefined
    try {
      await fixture.call("task", foreground)
      update(fixture, parent, { location: { directory: "/elsewhere" } })
      const waits = fixture.trace.filter((entry) => entry === "native.wait").length
      restarted = await restart(fixture)
      expect(fixture.trace.filter((entry) => entry === "native.wait")).toHaveLength(waits)
      expect(debts(fixture)).toHaveLength(1)
    } finally {
      await restarted?.cleanup()
      await fixture.close()
    }
  })

  test.each([
    { name: "whose parent was deleted", tag: "SessionNotFoundError", failures: 0 },
    { name: "whose parent was deleted on an engine before v2.6", tag: "Session.NotFoundError", failures: 0 },
    { name: "whose parent could not be read at first", tag: "SessionNotFoundError", failures: 1 },
  ])("a debt $name does not keep the next one from being reported", async ({ tag, failures }) => {
    const cleared = Promise.withResolvers<void>()
    let removals = 0
    let refusals = failures
    const fixture = await createNativeTaskFixture({
      status: "running",
      missingSessionTag: tag,
      onWait: async (current, _signal, settle) => {
        if (current.session.outcome) return
        current.messages.push(answer("answer before the crash"))
        settle("succeeded")
      },
      onStorageRemove: () => {
        if (++removals === 2) cleared.resolve()
      },
    })
    let restarted: Awaited<ReturnType<typeof restart>> | undefined
    try {
      await fixture.call("task", foreground)
      const owed = debts(fixture)[0]
      const own = [...fixture.storage]
      fixture.storage.clear()
      fixture.storage.set("foreground-task/ses_gone_child/msg_gone", {
        ...owed,
        notice: "msg_gone",
        childID: "ses_gone_child",
        parentID: "ses_gone",
      })
      for (const [key, value] of own) fixture.storage.set(key, value)
      const get = fixture.ctx.session.get
      Object.assign(fixture.ctx.session, {
        get: async (...input: Parameters<typeof get>) => {
          if (input[0].sessionID === "ses_gone" && refusals-- > 0) throw new Error("database is locked")
          return get(...input)
        },
      })
      restarted = await restart(fixture)
      await cleared.promise
      expect(fixture.notices).toHaveLength(1)
      expect(fixture.notices[0]).toMatchObject({ id: owed?.notice, sessionID: parent })
      expect(debts(fixture)).toEqual([])
    } finally {
      await restarted?.cleanup()
      await fixture.close()
    }
  })

  test("repeats a notice the engine refused, under the same ID", async () => {
    const cleared = Promise.withResolvers<void>()
    const attempts: (string | null | undefined)[] = []
    let waits = 0
    const fixture = await createNativeTaskFixture({
      status: "running",
      foregroundHandoffMs: 1,
      dependencies: { foregroundTiming: { reportRetryMs: [1, 1] } },
      onWait: async (current, signal, settle) => {
        if (++waits === 1) return until(signal)
        current.messages.push(answer("late answer"))
        settle("succeeded")
      },
      beforeNotice: async (notice) => {
        attempts.push(notice.id)
        if (attempts.length < 3) throw new Error("database is locked")
      },
      onStorageRemove: () => cleared.resolve(),
    })
    try {
      await fixture.call("task", foreground)
      await cleared.promise
      expect(attempts).toHaveLength(3)
      expect(new Set(attempts).size).toBe(1)
      expect(fixture.notices).toHaveLength(1)
    } finally {
      await fixture.close()
    }
  })

  test("hands a child off at the configured time and reports its end once", async () => {
    const finish = Promise.withResolvers<void>()
    const cleared = Promise.withResolvers<void>()
    let waits = 0
    const fixture = await createNativeTaskFixture({
      status: "running",
      foregroundHandoffMs: 1,
      onWait: async (current, signal, settle) => {
        if (++waits === 1) return until(signal)
        await finish.promise
        current.messages.push(answer("late answer"))
        settle("succeeded")
      },
      onStorageRemove: () => cleared.resolve(),
    })
    try {
      const result = await fixture.call("task", foreground)
      expect(nativeSubagentResult.parse(result.output).status).toBe("running")
      expect(result.content).toContain("You will receive one <background-result")
      expect(result.metadata).toMatchObject({ status: "running" })
      expect(fixture.sessions.get(child)?.outcome).toBeUndefined()
      // A step of the child must not start a second report.
      await step(fixture)
      finish.resolve()
      await cleared.promise
      expect(waits).toBe(2)
      expect(fixture.notices).toHaveLength(1)
      expect(fixture.notices[0]?.text).toContain("late answer")
      expect(fixture.notices[0]).not.toHaveProperty("resume")
    } finally {
      await fixture.close()
    }
  })

  test("a late report clears only its own call's debt", async () => {
    const stalled = Promise.withResolvers<void>()
    const admit = Promise.withResolvers<void>()
    const cleared = Promise.withResolvers<string>()
    let waits = 0
    const fixture = await createNativeTaskFixture({
      status: "running",
      foregroundHandoffMs: 1,
      onWait: async (current, signal, settle) => {
        // The first call hands over, its reporter finds the end, and the second call hands over again.
        if (++waits !== 2) return until(signal)
        current.messages.push(answer("first answer"))
        settle("succeeded")
      },
      beforeNotice: async () => {
        stalled.resolve()
        await admit.promise
      },
      onStorageRemove: (key) => cleared.resolve(key),
    })
    try {
      await fixture.call("task", foreground)
      const first = debts(fixture)[0]?.notice
      await stalled.promise
      await fixture.call(
        "task",
        { task_id: child, prompt: "more work", run_in_background: false },
        { id: CallID.make("call_second") },
      )
      expect(debts(fixture)).toHaveLength(2)
      admit.resolve()
      expect(await cleared.promise).toContain(String(first))
      expect(debts(fixture)).toHaveLength(1)
      expect(debts(fixture)[0]?.notice).not.toBe(first)
      expect(fixture.notices).toHaveLength(1)
      expect(fixture.notices[0]).toMatchObject({ id: first, text: expect.stringContaining("first answer") })
    } finally {
      await fixture.close()
    }
  })

  test.each<{ name: string; change: Partial<NativeSession> | undefined; resume: boolean[] }>([
    { name: "a stopped parent without waking it", change: { outcome: "interrupted" }, resume: [false] },
    {
      name: "an archived parent without waking it",
      change: { time: { created: 1, updated: 1, archived: 2 } },
      resume: [false],
    },
    { name: "a parent that moved", change: { location: { directory: "/elsewhere" } }, resume: [true] },
    {
      name: "a parent that runs again after a stop",
      change: { outcome: "interrupted", time: { created: 1, updated: 1, idle: 2, busy: 3 } },
      resume: [true],
    },
    { name: "nobody when the parent was deleted", change: undefined, resume: [] },
  ])("after the handover reports to $name", async ({ change, resume }) => {
    const finish = Promise.withResolvers<void>()
    const cleared = Promise.withResolvers<void>()
    let waits = 0
    const fixture = await createNativeTaskFixture({
      status: "running",
      foregroundHandoffMs: 1,
      onWait: async (current, signal, settle) => {
        if (++waits === 1) return until(signal)
        await finish.promise
        current.messages.push(answer("late answer"))
        settle("succeeded")
      },
      onStorageRemove: () => cleared.resolve(),
    })
    try {
      await fixture.call("task", foreground)
      if (change) update(fixture, parent, change)
      else fixture.sessions.delete(parent)
      finish.resolve()
      await cleared.promise
      expect(fixture.notices.map((notice) => notice.resume !== false)).toEqual(resume)
      expect(debts(fixture)).toEqual([])
    } finally {
      await fixture.close()
    }
  })

  test("promises no notice for a handed-off child that asked for none", async () => {
    const fixture = await createNativeTaskFixture({
      status: "running",
      foregroundHandoffMs: 1,
      onWait: (_child, signal) => (signal ? until(signal) : Promise.resolve()),
    })
    try {
      const result = await fixture.call("task", { ...foreground, wake: "none" })
      expect(nativeSubagentResult.parse(result.output).status).toBe("running")
      expect(result.content).not.toContain("You will receive")
      expect(debts(fixture)).toEqual([])
    } finally {
      await fixture.close()
    }
  })

  test("keeps owing a notice when the child stops without a recorded outcome", async () => {
    const fixture = await createNativeTaskFixture({ status: "running", onWait: async () => {} })
    try {
      const result = await fixture.call("task", foreground)
      expect(nativeSubagentResult.parse(result.output).status).toBe("running")
      expect(result.content).toContain("You will receive one <background-result")
      expect(debts(fixture)).toHaveLength(1)
    } finally {
      await fixture.close()
    }
  })

  test("refuses an answer from a child it does not own", async () => {
    const fixture = await createNativeTaskFixture({
      status: "running",
      onWait: async (current, _signal, settle) => {
        current.messages.push(answer("foreign"))
        settle("succeeded")
        const session = fixture.sessions.get(child)
        if (session) fixture.sessions.set(child, { ...session, metadata: {} })
      },
    })
    try {
      await expect(fixture.call("task", foreground)).rejects.toBeInstanceOf(NativeTaskError)
    } finally {
      await fixture.close()
    }
  })
})
