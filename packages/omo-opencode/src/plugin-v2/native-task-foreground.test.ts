/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test"
import { nativeSubagentResult } from "./native-task-arguments"
import { createNativeTaskFixture } from "./native-task-test-fixture"
import type { NativeMessage } from "./native-task-types"
import { NativeTaskError } from "./native-task-types"

// An engine that runs every subagent in the background answers a foreground launch with a running receipt.
const foreground = { subagent_type: "worker", prompt: "work", run_in_background: false }

const answer = (text: string, error?: string): NativeMessage => ({
  id: "msg_answer",
  type: "assistant",
  agent: "worker",
  model: { id: "chat", providerID: "provider" },
  time: { created: 3, completed: 4 },
  content: text ? [{ type: "text", text }] : [],
  ...(error ? { error: { type: "unknown", message: error } } : { finish: "stop" }),
})

describe("foreground task on a background-only engine", () => {
  test("waits for the child and returns its answer once", async () => {
    const fixture = await createNativeTaskFixture({
      status: "running",
      onWait: async (child, _signal, settle) => {
        child.messages.push(answer("the child's answer"))
        settle("succeeded")
      },
    })
    try {
      const result = await fixture.call("task", foreground)
      expect(nativeSubagentResult.parse(result.output)).toEqual({
        sessionID: "ses_child_1",
        status: "completed",
        output: "the child's answer",
      })
      expect(result.content).toContain('state="completed">\nthe child\'s answer\n</subagent>')
      expect(result.metadata).toMatchObject({ status: "completed", backgroundTaskId: "bg_ses_child_1" })
      // The engine must not report the same answer again.
      expect(fixture.launches[0]).toMatchObject({ background: false, notice: "none" })
    } finally {
      await fixture.close()
    }
  })

  test("leaves a background task running and its notice as requested", async () => {
    const fixture = await createNativeTaskFixture({ status: "running" })
    try {
      const result = await fixture.call("task", { ...foreground, run_in_background: true })
      expect(nativeSubagentResult.parse(result.output).status).toBe("running")
      expect(fixture.launches[0]?.notice).toBeUndefined()
      expect(fixture.trace).not.toContain("native.wait")
    } finally {
      await fixture.close()
    }
  })

  test("reports a failed child as a failure with its error", async () => {
    const fixture = await createNativeTaskFixture({
      status: "running",
      onWait: async (child, _signal, settle) => {
        child.messages.push(answer("", "provider exploded"))
        settle("failed")
      },
    })
    try {
      await expect(fixture.call("task", foreground)).rejects.toThrow("provider exploded")
    } finally {
      await fixture.close()
    }
  })

  test("reports a cancelled child as a failure", async () => {
    const fixture = await createNativeTaskFixture({
      status: "running",
      onWait: async (_child, _signal, settle) => settle("interrupted"),
    })
    try {
      await expect(fixture.call("task", foreground)).rejects.toMatchObject({ code: "native-child-cancelled" })
    } finally {
      await fixture.close()
    }
  })

  test("cancels the child when the waiting call is interrupted", async () => {
    const caller = new AbortController()
    const fixture = await createNativeTaskFixture({
      status: "running",
      signal: caller.signal,
      onWait: async (_child, signal) => {
        caller.abort(new Error("caller interrupted"))
        signal?.throwIfAborted()
      },
    })
    try {
      await expect(fixture.call("task", foreground)).rejects.toThrow("caller interrupted")
      expect(fixture.sessions.get("ses_child_1")?.outcome).toBe("interrupted")
    } finally {
      await fixture.close()
    }
  })

  test("hands a child off at the configured limit without cancelling it", async () => {
    const fixture = await createNativeTaskFixture({
      status: "running",
      foregroundHandoffMs: 1,
      onWait: (_child, signal) =>
        new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason))),
    })
    try {
      const result = await fixture.call("task", foreground)
      expect(nativeSubagentResult.parse(result.output).status).toBe("running")
      expect(fixture.launches[0]?.notice).toBeUndefined()
      expect(fixture.sessions.get("ses_child_1")?.outcome).toBeUndefined()
    } finally {
      await fixture.close()
    }
  })

  test("refuses an answer from a child it does not own", async () => {
    const fixture = await createNativeTaskFixture({
      status: "running",
      onWait: async (child, _signal, settle) => {
        child.messages.push(answer("foreign"))
        settle("succeeded")
        const session = fixture.sessions.get("ses_child_1")
        if (session) fixture.sessions.set("ses_child_1", { ...session, metadata: {} })
      },
    })
    try {
      await expect(fixture.call("task", foreground)).rejects.toBeInstanceOf(NativeTaskError)
    } finally {
      await fixture.close()
    }
  })
})
