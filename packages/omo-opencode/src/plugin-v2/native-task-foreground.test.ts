/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test"
import { nativeSubagentResult } from "./native-task-arguments"
import { createNativeTaskRuntime } from "./native-task-runtime"
import { createNativeTaskFixture, type NativeTaskFixture } from "./native-task-test-fixture"
import type { NativeMessage } from "./native-task-types"
import { NATIVE_TASK_METADATA_KEY, NativeTaskError, nativeTaskMetadata } from "./native-task-types"

// An engine that runs every subagent in the background answers a foreground launch with a running receipt.
const foreground = { subagent_type: "worker", prompt: "work", run_in_background: false }
const child = "ses_child_1"

const answer = (text: string, error?: string): NativeMessage => ({
  id: "msg_answer",
  type: "assistant",
  agent: "worker",
  model: { id: "chat", providerID: "provider" },
  time: { created: 3, completed: 4 },
  content: text ? [{ type: "text", text }] : [],
  ...(error ? { error: { type: "unknown", message: error } } : { finish: "stop" }),
})
const task = (fixture: NativeTaskFixture) =>
  nativeTaskMetadata.parse(fixture.sessions.get(child)?.metadata?.[NATIVE_TASK_METADATA_KEY])
const step = (fixture: NativeTaskFixture) =>
  fixture.applyContext({ sessionID: child, options: {} } as Parameters<NativeTaskFixture["applyContext"]>[0])
const until = (signal: AbortSignal | undefined) =>
  new Promise<never>((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason)))

describe("foreground task on a background-only engine", () => {
  test("waits for the child and returns its answer once", async () => {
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
      expect(task(fixture).owedNotice).toBeUndefined()
      expect(fixture.notices).toEqual([])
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
      expect(task(fixture).owedNotice).toBeUndefined()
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
      expect(task(fixture).owedNotice).toBeUndefined()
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
      expect(task(fixture).owedNotice).toBeUndefined()
    } finally {
      await fixture.close()
    }
  })

  test.each([
    { name: "stops with its turn", event: { type: "session.execution.interrupted", reason: "user" } },
    { name: "goes on after only this call was stopped", event: { type: "session.step.started" } },
  ])("cancels the child when the caller $name, without waking it", async ({ event }) => {
    const caller = new AbortController()
    const cancelled = Promise.withResolvers<void>()
    const fixture = await createNativeTaskFixture({
      status: "running",
      signal: caller.signal,
      onWait: async (_child, signal) => {
        caller.abort(new Error("caller interrupted"))
        signal?.throwIfAborted()
      },
      onCancelChild: () => cancelled.resolve(),
    })
    try {
      await expect(fixture.call("task", foreground)).rejects.toThrow("caller interrupted")
      const { type, ...data } = { reason: undefined, ...event }
      fixture.publish({ type, data: { sessionID: "ses_parent", ...data } })
      await cancelled.promise
      expect(fixture.sessions.get(child)?.outcome).toBe("interrupted")
      expect(task(fixture).owedNotice).toBeUndefined()
      expect(fixture.notices).toEqual([])
    } finally {
      await fixture.close()
    }
  })

  test("cancels a child whose launch the caller's stop interrupted, without waking the caller", async () => {
    const caller = new AbortController()
    const cancelled = Promise.withResolvers<void>()
    const fixture = await createNativeTaskFixture({
      status: "running",
      signal: caller.signal,
      beforeNativeResult: async () => {
        caller.abort(new Error("stopped while launching"))
        caller.signal.throwIfAborted()
      },
      onCancelChild: () => cancelled.resolve(),
    })
    try {
      await expect(fixture.call("task", foreground)).rejects.toThrow("stopped while launching")
      fixture.publish({ type: "session.execution.interrupted", data: { sessionID: "ses_parent", reason: "user" } })
      await cancelled.promise
      expect(task(fixture).owedNotice).toBeUndefined()
      expect(fixture.notices).toEqual([])
    } finally {
      await fixture.close()
    }
  })

  test("survives an engine shutdown and reports the child once it finishes", async () => {
    const caller = new AbortController()
    const closed = Promise.withResolvers<void>()
    const noticed = Promise.withResolvers<void>()
    let waits = 0
    const fixture = await createNativeTaskFixture({
      status: "running",
      signal: caller.signal,
      onWait: async (current, signal, settle) => {
        if (++waits === 1) {
          caller.abort(new Error("engine closing"))
          signal?.throwIfAborted()
        }
        current.messages.push(answer("answer after the restart"))
        settle("succeeded")
      },
      onEventsClosed: () => closed.resolve(),
      onNotice: () => noticed.resolve(),
    })
    const restarted = createNativeTaskRuntime(fixture.ctx)
    try {
      await expect(fixture.call("task", foreground)).rejects.toThrow("engine closing")
      fixture.publish({
        type: "session.execution.interrupted",
        data: { sessionID: "ses_parent", reason: "shutdown" },
      })
      await closed.promise
      expect(fixture.trace).not.toContain(`native.cancelled:${child}`)
      const owed = task(fixture).owedNotice
      expect(owed).toStartWith("msg_")
      // The next engine loads the bridge anew and continues the child, whose first step runs the context hook.
      await fixture.runtime.cleanup()
      restarted.bindManagers(fixture.bindings.config, fixture.bindings.managers)
      restarted.bindTools(fixture.bindings.tools)
      await restarted.install()
      await step(fixture)
      await noticed.promise
      expect(fixture.notices).toHaveLength(1)
      expect(fixture.notices[0]).toMatchObject({
        id: owed,
        sessionID: "ses_parent",
        text: expect.stringContaining("answer after the restart"),
        metadata: { source: "subagent", childID: child, state: "completed" },
      })
    } finally {
      await restarted.cleanup()
      await fixture.close()
    }
  })

  test("hands a child off at the configured time and reports its end once", async () => {
    const finish = Promise.withResolvers<void>()
    const noticed = Promise.withResolvers<void>()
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
      onNotice: () => noticed.resolve(),
    })
    try {
      const result = await fixture.call("task", foreground)
      expect(nativeSubagentResult.parse(result.output).status).toBe("running")
      expect(result.content).toContain("You will receive one <background-result")
      expect(fixture.sessions.get(child)?.outcome).toBeUndefined()
      // A step of the child must not start a second report.
      await step(fixture)
      finish.resolve()
      await noticed.promise
      expect(waits).toBe(2)
      expect(fixture.notices).toHaveLength(1)
      expect(fixture.notices[0]?.text).toContain("late answer")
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
      expect(task(fixture).owedNotice).toBeUndefined()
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
      expect(task(fixture).owedNotice).toStartWith("msg_")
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
