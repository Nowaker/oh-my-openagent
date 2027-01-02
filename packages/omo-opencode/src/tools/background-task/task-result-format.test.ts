import { describe, expect, test } from "bun:test"

import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import type { BackgroundTask } from "../../features/background-agent"
import { endedEarlyNote } from "../../features/background-agent/session-stopped-on-error"
import type { BackgroundOutputClient } from "./clients"
import { createBackgroundOutput } from "./create-background-output"
import { formatFullSession } from "./full-session-format"
import { formatTaskResult } from "./task-result-format"

function createTask(overrides: Partial<BackgroundTask> = {}): BackgroundTask {
  return {
    id: "task-1",
    sessionId: "ses-1",
    parentSessionId: "main-1",
    parentMessageId: "msg-1",
    description: "background task",
    prompt: "do work",
    agent: "test-agent",
    status: "completed",
    startedAt: new Date("2026-01-01T00:00:00.000Z"),
    completedAt: new Date("2026-01-01T00:00:05.000Z"),
    ...overrides,
  }
}

describe("formatTaskResult", () => {
  test("returns assistant session errors instead of masking them as success text", async () => {
    const task = createTask()
    const client: BackgroundOutputClient = {
      session: {
        messages: async () => ({
          data: [
            {
              info: {
                role: "assistant",
                time: { created: 1 },
                error: { data: { message: "Forbidden: Selected provider is forbidden" } },
              },
              parts: [],
            },
          ],
        }),
      },
    }

    const output = await formatTaskResult(task, client)

    expect(output).toContain("Session error")
    expect(output).toContain("Forbidden: Selected provider is forbidden")
  })

  const ESC = { name: "MessageAbortedError", data: { message: "Aborted", cause: "cancel", requester: "tui" } }
  test.each([
    ["between two steps", "between", { finish: "tool-calls", ended: "cancel" }, "Partial words"],
    ["in the middle of a step", "inside", { error: ESC }, "Partial words"],
    ["before it wrote anything", "empty", { error: ESC }, undefined],
  ] as const)("#given a child a person ended %s #when its result or full session is read #then both say so, with the text it had", async (_name, id, step, text) => {
    // given
    const task = createTask({ sessionId: `ses-ended-${id}` })
    const parts = text ? [{ type: "text", text }] : []
    const client: BackgroundOutputClient = {
      session: { messages: async () => ({ data: [{ info: { role: "assistant", time: { created: 1 }, ...step }, parts }] }) },
    }

    // when
    const first = await formatTaskResult(task, client)
    const again = await formatTaskResult(task, client)
    const full = await formatFullSession(task, client, { includeThinking: false, includeToolResults: false })

    // then
    for (const output of [first, again, full]) expect(output).toContain(endedEarlyNote("cancel"))
    for (const output of [first, full]) expect(output.includes("Partial words")).toBe(text !== undefined)
    expect(first).not.toContain("Session error")
  })

  test.each([["opencode", { ended: "cancel" }], ["OMO", { error: { name: "MessageAbortedError", data: { message: "Aborted" } } }]] as const)(
    "#given a task a person stopped, ended by %s #when background_output reads it #then it has the text until then and the note, not only a status", async (by, step) => {
    // given
    const task = createTask({ id: "bg_stopped", sessionId: `ses-stopped-${by}`, status: "cancelled", stoppedByPerson: true })
    const client: BackgroundOutputClient = {
      session: { messages: async () => ({ data: [{ info: { role: "assistant", time: { created: 1 }, ...step }, parts: [{ type: "text", text: "Partial words" }] }] }) },
    }
    const tool = createBackgroundOutput(unsafeTestValue({ getTask: () => task }), client)
    const read = async (full_session: boolean) => String(await tool.execute({ task_id: task.id, full_session }, unsafeTestValue({ sessionID: "ses_parent", messageID: "msg_1" })))

    // when
    const outputs = [await read(false), await read(true)]

    // then
    for (const output of outputs) {
      expect(output).toContain(endedEarlyNote("cancel"))
      expect(output).toContain("Partial words")
    }
    expect(outputs[1]).toContain("Status: cancelled")
  })

  test("#given a child that errored and then recovered #when the result is formatted #then its answer is shown, not the old error", async () => {
    // given
    const task = createTask({ sessionId: "ses-recovered" })
    const error = { data: { message: "Rate limit reached for requests" } }
    const client: BackgroundOutputClient = {
      session: {
        messages: async () => ({
          data: [
            { info: { role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "work" }] },
            { info: { role: "assistant", time: { created: 2 }, error }, parts: [] },
            { info: { role: "user", time: { created: 3 } }, parts: [{ type: "text", text: "go on" }] },
            { info: { role: "assistant", time: { created: 4 } }, parts: [{ type: "text", text: "Done after all" }] },
          ],
        }),
      },
    }

    // when
    const output = await formatTaskResult(task, client)

    // then
    expect(output).toContain("Done after all")
    expect(output).not.toContain("Rate limit reached for requests")
  })

  test("#given a full answer whose closing compaction failed #when the result is formatted #then the answer is shown, not the summary's error", async () => {
    // given
    const task = createTask({ sessionId: "ses-compaction" })
    const client: BackgroundOutputClient = {
      session: {
        messages: async () => ({
          data: [
            { info: { role: "assistant", time: { created: 1 } }, parts: [{ type: "text", text: "Full answer" }] },
            { info: { role: "user", time: { created: 2 } }, parts: [{ type: "compaction" }] },
            {
              info: {
                role: "assistant",
                summary: true,
                time: { created: 3 },
                error: { data: { message: "rejected" } },
              },
              parts: [{ type: "text", text: "Half a summary" }],
            },
          ],
        }),
      },
    }

    // when
    const output = await formatTaskResult(task, client)

    // then
    expect(output).toContain("Full answer")
    expect(output).not.toContain("Session error")
    expect(output).not.toContain("Half a summary")
  })
})
