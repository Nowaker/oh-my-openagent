import { afterEach, describe, expect, test } from "bun:test"
import type { Message, Part } from "@opencode-ai/sdk"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { _resetForTesting, updateSessionAgent } from "../features/claude-code-session-state"
import { isTangibleProgressTool } from "../hooks/atlas/tool-progress"
import { createBashFileReadGuardHook } from "../hooks/bash-file-read-guard"
import { createCategorySkillReminderHook } from "../hooks/category-skill-reminder"
import { createJsonErrorRecoveryHook } from "../hooks/json-error-recovery"
import { createNonInteractiveEnvHook } from "../hooks/non-interactive-env"
import { findMatchingHooks, transformToolName } from "../shared"
import { applyToolAfter, applyToolBefore } from "./hook-bridge-tools"

type BeforeHandler = Parameters<typeof applyToolBefore>[1]
type AfterEvent = Parameters<typeof applyToolAfter>[0]

function shellBefore(command: string) {
  return { tool: "shell", sessionID: "ses_view", id: "call_view", input: { command, workdir: "/w" } }
}

function shellAfter(text: string): AfterEvent {
  return {
    tool: "shell",
    sessionID: "ses_view",
    id: "call_view",
    input: { command: "printf x", workdir: "/w" },
    status: "completed",
    result: { content: [{ type: "text", text }], metadata: {} },
  }
}

async function messageOf(handler: NonNullable<ReturnType<typeof createBashFileReadGuardHook>["tool.execute.before"]>) {
  let message: string | undefined
  const wrapped: BeforeHandler = async (input, output) => {
    await handler(input, output)
    message = (output as { message?: string }).message
  }
  return { wrapped, message: () => message }
}

afterEach(() => _resetForTesting())

describe("v1 tool view", () => {
  test("#given a v2 shell call #when a before hook runs #then it sees bash and the engine gets shell back", async () => {
    // given
    const event = shellBefore("ls")
    const seen: string[] = []
    // when
    await applyToolBefore(event, async (input) => {
      seen.push(input.tool)
    })
    // then
    expect(seen).toEqual(["bash"])
    expect(event.tool).toBe("shell")
    expect(event.input).toEqual({ command: "ls", workdir: "/w" })
  })

  test("#given a v2 path argument #when hooks read and redirect filePath #then the engine keeps path only", async () => {
    // given
    const untouched = { tool: "read", sessionID: "ses", id: "c1", input: { path: "a.ts", limit: 5 } }
    const redirected = { tool: "edit", sessionID: "ses", id: "c2", input: { path: "a.ts" } }
    const seen: unknown[] = []
    // when
    await applyToolBefore(untouched, async (_input, output) => {
      seen.push(output.args)
    })
    await applyToolBefore(redirected, async (_input, output) => {
      ;(output.args as { filePath: string }).filePath = "b.ts"
    })
    // then
    expect(seen).toEqual([{ path: "a.ts", limit: 5, filePath: "a.ts" }])
    expect(untouched.input).toEqual({ path: "a.ts", limit: 5 })
    expect(redirected.input).toEqual({ path: "b.ts" })
  })

  test("#given an after hook on a v2 read #then it sees filePath beside path", async () => {
    // given
    const event: AfterEvent = {
      tool: "read",
      sessionID: "ses",
      id: "c",
      input: { path: "a.ts" },
      status: "completed",
      result: { content: "body", metadata: {} },
    }
    const seen: unknown[] = []
    // when
    await applyToolAfter(event, async (input) => {
      seen.push(input.args)
    })
    // then
    expect(seen).toEqual([{ path: "a.ts", filePath: "a.ts" }])
    expect(event.input).toEqual({ path: "a.ts" })
  })
})

describe("bash-matching v1 hooks on a v2 shell call", () => {
  test("#given a shell cat #then bash-file-read-guard warns", async () => {
    // given
    const probe = await messageOf(createBashFileReadGuardHook()["tool.execute.before"]!)
    // when
    await applyToolBefore(shellBefore("cat note.txt"), probe.wrapped)
    // then
    expect(probe.message()).toContain("Prefer the Read tool")
  })

  test("#given a shell vim #then non-interactive-env warns about the banned command", async () => {
    // given
    const probe = await messageOf(createNonInteractiveEnvHook(unsafeTestValue({}))["tool.execute.before"])
    // when
    await applyToolBefore(shellBefore("vim note.txt"), probe.wrapped)
    // then
    expect(probe.message()).toContain("vim")
  })

  test("#given shell output naming a JSON parse error #then json-error-recovery leaves it alone as on v1 bash", async () => {
    // given
    const event = shellAfter("SyntaxError: Unexpected token } in JSON at position 3")
    // when
    await applyToolAfter(event, createJsonErrorRecoveryHook(unsafeTestValue({}))["tool.execute.after"])
    // then
    if (event.status !== "completed") throw new Error("fixture must stay completed")
    expect(event.result.content).toEqual([{ type: "text", text: "SyntaxError: Unexpected token } in JSON at position 3" }])
  })

  test("#given three shell calls by sisyphus #then category-skill-reminder queues its reminder", async () => {
    // given
    updateSessionAgent("ses_view", "sisyphus")
    const hook = createCategorySkillReminderHook(unsafeTestValue({ client: { tui: { showToast: async () => {} } } }))
    // when
    for (let index = 0; index < 3; index++) await applyToolAfter(shellAfter("ok"), hook["tool.execute.after"])
    const messages: { info: Message; parts: Part[] }[] = [
      {
        info: unsafeTestValue({ id: "msg_view", sessionID: "ses_view", role: "user", time: { created: 1 } }),
        parts: [unsafeTestValue({ id: "prt_view", sessionID: "ses_view", messageID: "msg_view", type: "text", text: "go" })],
      },
    ]
    await hook["experimental.chat.messages.transform"]({}, { messages })
    // then
    expect(messages[0]?.parts.some((part) => part.type === "text" && part.synthetic === true)).toBe(true)
  })

  test("#given a shell call #then atlas counts it as tangible progress and Claude Bash matchers apply", async () => {
    // given
    const names: string[] = []
    // when
    await applyToolAfter(shellAfter("ok"), async (input) => {
      names.push(input.tool)
    })
    await applyToolBefore(shellBefore("ls"), async (input) => {
      names.push(input.tool)
    })
    // then
    expect(names.map(isTangibleProgressTool)).toEqual([true, true])
    const claude = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command" as const, command: "true" }] }] }
    expect(findMatchingHooks(claude, "PreToolUse", transformToolName(names[1] ?? ""))).toHaveLength(1)
  })
})
