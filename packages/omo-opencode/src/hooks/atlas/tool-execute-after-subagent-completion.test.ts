/// <reference types="bun-types" />

import { afterEach, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PluginInput } from "@opencode-ai/plugin"
import {
  collectGitDiffStats as productionCollectGitDiffStats,
  formatFileChanges as productionFormatFileChanges,
} from "../../shared/git-worktree"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { endedEarlyNote } from "../../features/background-agent/session-stopped-on-error"
import { getTaskSessionState, writeBoulderState } from "../../features/boulder-state"
import { formatFullSession } from "../../tools/background-task/full-session-format"
import { formatTaskResult } from "../../tools/background-task/task-result-format"
import { processMessages } from "../../tools/call-omo-agent/message-processor"
import { buildSyncTaskCompletion } from "../../tools/delegate-task/sync-completion-message"
import { fetchSyncResult } from "../../tools/delegate-task/sync-result-fetcher"
import { handOffSyncTask } from "../../tools/delegate-task/sync-foreground-handoff"
import { handleSubagentCompletionAfter } from "./tool-execute-after-subagent-completion"

type SessionGetInput = { readonly path: { readonly id: string } }
type SessionGetResult = {
  readonly data: { readonly parentID: string | undefined }
  readonly error?: undefined
  readonly request: Request
  readonly response: Response
}

describe("handleSubagentCompletionAfter background_output incomplete reports", () => {
  const temporaryDirectories: string[] = []

  afterEach(() => {
    for (const directory of temporaryDirectories.splice(0)) {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  function createSessionGetResult(parentID: string | undefined): SessionGetResult {
    return {
      data: { parentID },
      error: undefined,
      request: new Request("https://example.com/session"),
      response: new Response(null, { status: 200 }),
    }
  }

  function createContext(): PluginInput {
    const directory = mkdtempSync(join(tmpdir(), "atlas-background-output-incomplete-"))
    temporaryDirectories.push(directory)

    return unsafeTestValue<PluginInput>({
      client: {
        session: {
          get: async (input: SessionGetInput) =>
            createSessionGetResult(input.path.id === "ses_child" ? "ses_parent" : undefined),
        },
      },
      directory,
      worktree: directory,
      serverUrl: new URL("https://example.com"),
      $: Bun.$,
    })
  }

  async function runBackgroundOutput(output: string, ctx = createContext()): Promise<{
    readonly output: string
    readonly collectCalls: number
  }> {
    let collectCalls = 0
    const collectGitDiffStats: typeof productionCollectGitDiffStats = () => {
      collectCalls += 1
      return []
    }
    const formatFileChanges: typeof productionFormatFileChanges = () => "No file changes"
    const toolOutput = {
      title: "background_output",
      output,
      metadata: { sessionId: "ses_child" },
    }

    await handleSubagentCompletionAfter({
      ctx,
      pendingTaskRefs: new Map(),
      autoCommit: true,
      getState: () => ({ promptFailureCount: 0 }),
      collectGitDiffStats,
      formatFileChanges,
      toolInput: {
        tool: "background_output",
        sessionID: "ses_parent",
        callID: "call-background-output",
      },
      toolOutput,
      metadataSessionId: "ses_child",
    })

    return { output: toolOutput.output, collectCalls }
  }

  for (const status of ["pending", "running", "error", "cancelled", "interrupt"] as const) {
    it(`#given a ${status} task status table #when handled #then it is left untouched`, async () => {
      const output = `# Task Status

| Field | Value |
|-------|-------|
| Task ID | \`bg_${status}\` |
| Description | Implement auth flow |
| Agent | Sisyphus Junior |
| Status | **${status}** |
| Session ID | \`ses_child\` |
`

      const result = await runBackgroundOutput(output)

      expect(result.output).toBe(output)
      expect(result.collectCalls).toBe(0)
    })
  }

  for (const status of ["pending", "running", "error", "cancelled", "interrupt"] as const) {
    it(`#given full-session output for a ${status} background task #when handled #then it is left untouched`, async () => {
      const output = `# Full Session Output

Task ID: bg_${status}
Description: Implement auth flow
Status: ${status}
Session ID: ses_child
Total messages: 1
Returned: 1
Has more: false

## Messages

[assistant] 2026-01-01T00:00:00.000Z
Still working.
`

      const result = await runBackgroundOutput(output)

      expect(result.output).toBe(output)
      expect(result.collectCalls).toBe(0)
    })
  }

  it("#given full-session output for a completed background task #when handled #then verification reminder is appended", async () => {
    const output = `# Full Session Output

Task ID: bg_completed
Description: Implement auth flow
Status: completed
Session ID: ses_child
Total messages: 1
Returned: 1
Has more: false

## Messages

[assistant] 2026-01-01T00:00:00.000Z
Done.
`

    const result = await runBackgroundOutput(output)

    expect(result.output).toContain("ses_child")
    expect(result.collectCalls).toBe(1)
  })

  for (const ended of ["cancel", "reject"] as const) {
    it(`#given the result of a child a person ended (${ended}) #when handled #then it is not presented as completed work`, async () => {
      const output = `Task Result\n\nTask ID: bg_ended\nSession ID: ses_child\n\n---\n\n${endedEarlyNote(ended)}\n\nPartial words`

      const result = await runBackgroundOutput(output)

      expect(result.output).toBe(output)
      expect(result.collectCalls).toBe(0)
    })
  }

  /** A child's answer that quotes the note wherever a loose match could take it for OMO's own. */
  const QUOTING = `My reviewer did not finish:\n\n---\n\n${endedEarlyNote("cancel")}\nNote: ${endedEarlyNote("cancel")}\n\n## Messages\n\n${endedEarlyNote("reject")}`

  /** What each tool returns for a child with this last step, by OMO's own writers. */
  const written = {
    "background_output": (messages: unknown[], sessionId: string) =>
      formatTaskResult(unsafeTestValue({ id: "bg_1", sessionId, description: "Review", status: "completed" }), clientWith(messages)),
    "background_output, read again": async (messages: unknown[], sessionId: string) => {
      const read = () => written["background_output"](messages, sessionId)
      await read()
      return read()
    },
    "background_output with the full session": (messages: unknown[], sessionId: string) =>
      formatFullSession(unsafeTestValue({ id: "bg_1", sessionId, description: "Review", status: "completed" }), clientWith(messages), {
        includeThinking: false,
        includeToolResults: false,
      }),
    "call_omo_agent": (messages: unknown[], sessionId: string) =>
      processMessages(sessionId, unsafeTestValue({ client: clientWith(messages) })),
    "task": async (messages: unknown[], sessionId: string) => {
      const result = await fetchSyncResult(clientWith(messages), sessionId)
      if (!result.ok) throw new Error(result.error)
      return buildSyncTaskCompletion({
        activeSessionID: "ses_child",
        agentToUse: "sisyphus-junior",
        args: unsafeTestValue({ category: "quick" }),
        effectiveCategoryModel: undefined,
        parentContext: { sessionID: "ses_parent", messageID: "msg_parent" },
        startTime: new Date(),
        textContent: result.textContent,
      })
    },
  }
  function clientWith(messages: unknown[]): never {
    return unsafeTestValue<never>({ session: { messages: async () => ({ data: messages }) } })
  }
  const step = (text: string, extra: Record<string, unknown>) => [
    { info: { id: "msg_1", role: "assistant", time: { created: 1, completed: 2 }, ...extra }, parts: [{ type: "text", text }] },
  ]
  const writers = Object.entries(written).map(([name, write], index) => ({ name, write, index }))

  it.each(writers)("#given a child a person ended, read with $name #when handled #then it is not presented as completed work", async ({ write, index }) => {
    const output = await write(step(QUOTING, { finish: "tool-calls", ended: "cancel" }), `ses_ended_${index}`)

    const result = await runBackgroundOutput(output)

    expect(result.output).toBe(output)
    expect(result.collectCalls).toBe(0)
  })

  it.each([
    ["a task that was continued", "Task continued and completed in 5s.\n\n---\n\n"],
    ["a call_omo_agent child that stopped mid-turn", "The child ses_child stopped before its turn was finished, so this text may be incomplete.\n\n"],
  ])("#given %s and that a person ended #when handled #then it is not presented as completed work", async (_name, head) => {
    const output = `${head}${endedEarlyNote("reject")}\n\nPartial words`

    const result = await runBackgroundOutput(output)

    expect(result.output).toBe(output)
    expect(result.collectCalls).toBe(0)
  })

  it.each(writers.filter(({ name }) => name !== "background_output, read again"))(
    "#given a child that finished and quotes that note, read with $name #when handled #then its work is to be verified",
    async ({ write, index }) => {
      const output = await write(step(QUOTING, { finish: "stop" }), `ses_quoting_${index}`)

      const result = await runBackgroundOutput(output)

      expect(result.output).not.toBe(output)
      expect(result.collectCalls).toBe(1)
    },
  )

  it("#given a plan and a child that finished and quotes that note #when handled #then its session is tracked for the current task", async () => {
    const ctx = createContext()
    const planPath = join(ctx.directory, "plan.md")
    writeFileSync(planPath, "# Plan\n\n## TODOs\n- [ ] 1. Implement auth flow\n")
    writeBoulderState(ctx.directory, {
      active_plan: planPath,
      started_at: "2026-01-02T10:00:00Z",
      session_ids: ["ses_parent"],
      plan_name: "plan",
    })
    const output = await written["task"](step(QUOTING, { finish: "stop" }), "ses_quoting_tracked")

    await runBackgroundOutput(output, ctx)

    expect(getTaskSessionState(ctx.directory, "todo:1")?.session_id).toBe("opencode:ses_child")
  })

  it("#given a foreground child that moved to the background #when handled #then it is not presented as completed work", async () => {
    const output = await handOffSyncTask({
      manager: unsafeTestValue({ adoptForegroundSession: async () => ({ id: "bg_moved", wake: "each" }) }),
      taskId: "bg_moved",
      sessionID: "ses_child",
      parentSessionID: "ses_parent",
      parentAgent: undefined,
      args: { description: "Implement auth flow" },
      agentToUse: "sisyphus-junior",
      startTime: new Date(),
    })

    const result = await runBackgroundOutput(output)

    expect(result.output).toBe(output)
    expect(result.collectCalls).toBe(0)
  })

  it("#given background_output cannot fetch messages #when handled #then it is left untouched", async () => {
    const output = "Error fetching messages: task still running"

    const result = await runBackgroundOutput(output)

    expect(result.output).toBe(output)
    expect(result.collectCalls).toBe(0)
  })

  it("#given completed output contains a status-like table #when handled #then verification reminder is still appended", async () => {
    const output = `Completed implementation.

The generated report includes this markdown from the child process:

| Field | Value |
|-------|-------|
| Status | **running** |
`

    const result = await runBackgroundOutput(output)

    expect(result.output).toContain("ses_child")
    expect(result.collectCalls).toBe(1)
  })
})
