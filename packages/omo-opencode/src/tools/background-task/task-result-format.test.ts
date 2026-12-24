import { describe, expect, test } from "bun:test"

import type { BackgroundTask } from "../../features/background-agent"
import type { BackgroundOutputClient } from "./clients"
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
