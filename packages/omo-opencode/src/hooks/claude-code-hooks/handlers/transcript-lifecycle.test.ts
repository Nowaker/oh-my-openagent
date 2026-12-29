import { describe, expect, spyOn, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { PluginInput } from "@opencode-ai/plugin"
import { createClaudeCodeHooksHook } from "../claude-code-hooks-hook"
import { useEmptyHookConfig } from "./empty-hook-config.fixture"
import * as claudeSettings from "../config"
import * as extendedSettings from "../config-loader"
import { getToolInput } from "../tool-input-cache"
import type { ClaudeHooksConfig, PluginConfig } from "../types"

const sessionId = "ses_transcript"
const transcript = `transcripts/${sessionId}.jsonl`

function exerciseHooks(config: PluginConfig = {}, directory = process.cwd()) {
  let messageReads = 0
  const hook = createClaudeCodeHooksHook({
    directory,
    client: { session: {
      get: async () => ({ data: {} }),
      messages: async () => { messageReads++; return { data: [] } },
    }, tui: { showToast: async () => ({}) } },
  } as unknown as PluginInput, config)
  return {
    hook,
    messageReads: () => messageReads,
    async run() {
      const input = { sessionID: sessionId, tool: "bash", callID: "call_test" }
      await hook["chat.message"](input, { message: {}, parts: [{ type: "text", text: "fixture prompt" }] })
      await hook["tool.execute.before"](input, { args: { command: "fixture" } })
      await hook["tool.execute.after"](input, { title: "fixture", output: "fixture result", metadata: {} })
    },
    delete: () => hook.event({ event: { type: "session.deleted", properties: { info: { id: sessionId } } } }),
  }
}

describe("Claude hook transcript lifecycle", () => {
  useEmptyHookConfig()

  test("overlapping projects discover and keep independent recording decisions", async () => {
    const enabledDir = join(process.cwd(), "enabled")
    const disabledDir = join(process.cwd(), "disabled")
    const settings = { hooks: { Stop: [{ hooks: [{ type: "command", command: "true" }] }] } }
    for (const directory of [enabledDir, disabledDir]) {
      mkdirSync(join(directory, ".claude"), { recursive: true })
      writeFileSync(join(directory, ".claude", "settings.json"), JSON.stringify(settings))
    }
    mkdirSync(join(disabledDir, ".opencode"))
    writeFileSync(join(disabledDir, ".opencode", "opencode-cc-plugin.json"), JSON.stringify({ disabledHooks: { Stop: ["^true$"] } }))

    const config: PluginConfig = { disabledHooks: ["PreToolUse"] }
    const disabled = exerciseHooks(config, disabledDir)
    const enabled = exerciseHooks(config, enabledDir)
    const stalled = Promise.withResolvers<ClaudeHooksConfig | null>()
    const discovered = Promise.withResolvers<void>()
    const loadExtended = extendedSettings.loadPluginExtendedConfig
    const claude = spyOn(claudeSettings, "loadClaudeHooksConfig").mockImplementationOnce(() => stalled.promise)
    const extended = spyOn(extendedSettings, "loadPluginExtendedConfig").mockImplementation(async (directory) => {
      const result = await loadExtended(directory)
      if (directory === enabledDir) setImmediate(discovered.resolve)
      return result
    })
    const input = { sessionID: sessionId, tool: "bash", callID: "call_project" }
    try {
      await disabled.hook["tool.execute.before"](input, { args: { command: "disabled buffered" } })
      const enabledEvent = enabled.hook["tool.execute.before"](input, { args: { command: "enabled buffered" } })
      await disabled.delete()
      await enabledEvent
      expect(claude).toHaveBeenCalledWith(undefined, enabledDir)
      await discovered.promise
      expect(readFileSync(transcript, "utf8")).toContain("enabled buffered")

      await disabled.hook["tool.execute.after"]({ ...input, sessionID: "ses_disabled_project" }, { title: "disabled", output: "disabled dispatch", metadata: {} })
      await disabled.hook["tool.execute.before"]({ ...input, sessionID: "ses_disabled_project" }, { args: { command: "disabled later" } })
      expect(existsSync("transcripts/ses_disabled_project.jsonl")).toBe(false)

      disabled.hook.dispose()
      stalled.resolve(null)
      await new Promise<void>((resolve) => setImmediate(resolve))
      const later = enabled.hook["tool.execute.before"](input, { args: { command: "enabled later" } })
      const entries = readFileSync(transcript, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line))
      expect(entries.map((entry) => entry.tool_input.command)).toEqual(["enabled buffered", "enabled later"])
      await later
    } finally {
      stalled.resolve(null)
      disabled.hook.dispose()
      enabled.hook.dispose()
      extended.mockRestore()
      claude.mockRestore()
    }
  })

  test.each([
    { name: "no hooks", config: {}, settings: {}, extended: {} },
    { name: "global disable", config: { disabledHooks: true }, settings: { Stop: [{ hooks: [{ type: "command", command: "true" }] }] }, extended: {} },
    { name: "event disable", config: { disabledHooks: ["Stop"] } satisfies PluginConfig, settings: { Stop: [{ hooks: [{ type: "http", url: "http://localhost" }] }] }, extended: {} },
    { name: "command disable and blank action", config: {}, settings: { PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "true" }, { type: "http", url: " " }] }] }, extended: { PostToolUse: ["^true$"] } },
  ])("$name neither records nor removes transcripts", async ({ config, settings, extended }) => {
    writeFileSync("settings.json", JSON.stringify({ hooks: settings }))
    mkdirSync(".opencode")
    writeFileSync(".opencode/opencode-cc-plugin.json", JSON.stringify({ disabledHooks: extended }))
    const fixture = exerciseHooks(config)

    await fixture.run()
    expect(existsSync("transcripts")).toBe(false)
    expect(fixture.messageReads()).toBe(0)

    mkdirSync("transcripts")
    writeFileSync(transcript, "original\n")
    await fixture.delete()
    expect(readFileSync(transcript, "utf8")).toBe("original\n")
  })

  test("Stop receives ordered JSONL and session deletion leaves the persistent transcript intact", async () => {
    writeFileSync("reader.js", `const input = await Bun.stdin.json(); await Bun.write('received.jsonl', Bun.file(input.transcript_path));`)
    const command = `${JSON.stringify(process.execPath)} reader.js`
    writeFileSync("settings.json", JSON.stringify({ hooks: { Stop: [{ matcher: "NotATool", hooks: [{ type: "command", command }] }] } }))
    const fixture = exerciseHooks()

    await fixture.run()
    await fixture.hook.event({ event: { type: "session.idle", properties: { sessionID: sessionId } } })
    const entries = readFileSync("received.jsonl", "utf8").trimEnd().split("\n").map((line) => JSON.parse(line))
    expect(entries).toMatchObject([
      { type: "user", content: "fixture prompt" },
      { type: "tool_use", tool_name: "bash", tool_input: { command: "fixture" } },
      { type: "tool_result", tool_name: "bash", tool_input: { command: "fixture" }, tool_output: { output: "fixture result" } },
    ])
    fixture.hook.releaseSession(sessionId)
    fixture.hook.dispose()
    expect(existsSync(transcript)).toBe(true)
    await fixture.delete()
    expect(readFileSync(transcript, "utf8")).toBe(readFileSync("received.jsonl", "utf8"))
  })

  test("unmatched PostToolUse records history without fetching a temporary transcript", async () => {
    writeFileSync("settings.json", JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Read", hooks: [{ type: "command", command: "true" }] }] } }))
    const fixture = exerciseHooks()
    await fixture.run()
    expect(existsSync(transcript)).toBe(true)
    expect(fixture.messageReads()).toBe(0)
  })

  test("parallel tool events append in invocation order even when the second config read finishes first", async () => {
    const settings: ClaudeHooksConfig = { Stop: [{ matcher: "", hooks: [{ type: "command", command: "true" }] }] }
    const firstConfig = Promise.withResolvers<ClaudeHooksConfig | null>()
    const claude = spyOn(claudeSettings, "loadClaudeHooksConfig").mockResolvedValue(settings)
      .mockImplementationOnce(() => firstConfig.promise)
    const { hook } = exerciseHooks()
    const input = { sessionID: sessionId, tool: "bash", callID: "call_parallel" }
    const before = hook["tool.execute.before"](input, { args: { command: "first" } })
    const firstCallEndedAt = new Date().toISOString()
    await Bun.sleep(5)
    const after = hook["tool.execute.after"](input, { title: "fixture", output: "second", metadata: {} })
    try {
      await after
      expect(readFileSync(transcript, "utf8").trimEnd().split("\n")).toHaveLength(2)
      firstConfig.resolve(null)
      await before
      const next = hook["tool.execute.before"]({ ...input, sessionID: "ses_independent" }, { args: {} })
      expect(existsSync("transcripts/ses_independent.jsonl")).toBe(true)
      await next
    } finally {
      firstConfig.resolve(settings)
      await Promise.allSettled([before, after])
      claude.mockRestore()
    }
    await Promise.all([before, after])
    const entries = readFileSync(transcript, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line))
    expect(entries).toMatchObject([
      { type: "tool_use", tool_input: { command: "first" } },
      { type: "tool_result", tool_input: { command: "first" }, tool_output: { output: "second" } },
    ])
    expect(entries[0].timestamp <= firstCallEndedAt).toBe(true)
    expect(entries[0].timestamp < entries[1].timestamp).toBe(true)
  })

  test.each(["config read", "append"])("a failed %s does not wedge later writes", async (failure) => {
    const settings: ClaudeHooksConfig = { Stop: [{ matcher: "", hooks: [{ type: "command", command: "true" }] }] }
    const claude = spyOn(claudeSettings, "loadClaudeHooksConfig").mockResolvedValue(settings)
    if (failure === "config read") claude.mockRejectedValueOnce(new Error("fixture read failure"))
    const { hook } = exerciseHooks()
    const input = { sessionID: sessionId, tool: "bash", callID: "call_failure" }
    try {
      const failed = hook["tool.execute.before"](input, { args: { command: failure === "append" ? 1n : "first" } })
      if (failure === "config read") await expect(failed).rejects.toThrow("fixture read failure")
      else await failed
      await hook["tool.execute.before"]({ ...input, callID: "call_next" }, { args: { command: "next" } })
      const entries = readFileSync(transcript, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line))
      expect(entries.map((entry) => entry.tool_input.command)).toEqual(failure === "config read" ? ["first", "next"] : ["next"])
    } finally {
      hook.dispose()
      claude.mockRestore()
    }
  })

  test("stalled discovery does not hold callbacks or Stop, and Stop sees only the newest live entries", async () => {
    writeFileSync("reader.js", `const input = await Bun.stdin.json(); await Bun.write('received.jsonl', Bun.file(input.transcript_path));`)
    const command = `${JSON.stringify(process.execPath)} reader.js`
    const settings: ClaudeHooksConfig = { Stop: [{ matcher: "*", hooks: [{ type: "command", command }] }] }
    const claude = spyOn(claudeSettings, "loadClaudeHooksConfig").mockResolvedValue(settings)
      .mockImplementationOnce(() => new Promise(() => {}))
    const { hook } = exerciseHooks({ disabledHooks: ["PreToolUse"] })
    try {
      for (let index = 0; index <= 500; index++) {
        await hook["tool.execute.before"]({ sessionID: sessionId, tool: "bash", callID: `call_${index}` }, { args: { index } })
      }
      await hook["tool.execute.before"]({ sessionID: "ses_deleted", tool: "bash", callID: "call_deleted" }, { args: {} })
      await hook.event({ event: { type: "session.deleted", properties: { info: { id: "ses_deleted" } } } })
      expect(claude).toHaveBeenCalledTimes(1)
      expect(existsSync(transcript)).toBe(false)
      await hook.event({ event: { type: "session.idle", properties: { sessionID: sessionId } } })
      const entries = readFileSync("received.jsonl", "utf8").trimEnd().split("\n").map((line) => JSON.parse(line))
      expect(entries.map((entry) => entry.tool_input.index)).toEqual(Array.from({ length: 499 }, (_, index) => index + 2))
      expect(existsSync("transcripts/ses_deleted.jsonl")).toBe(false)
    } finally {
      hook.dispose()
      claude.mockRestore()
    }
  })

  test("globally disabled tool hooks skip both loaders but normalize and cache tool input", async () => {
    const claude = spyOn(claudeSettings, "loadClaudeHooksConfig")
    const extended = spyOn(extendedSettings, "loadPluginExtendedConfig")
    const { hook } = exerciseHooks({ disabledHooks: true })
    const input = { sessionID: sessionId, tool: "todowrite", callID: "call_disabled" }
    const output = { args: { todos: '[{"content":"fixture"}]' } }
    try {
      await hook["tool.execute.before"](input, output)
      expect(output.args).toEqual({ todos: [{ content: "fixture" }] })
      expect(getToolInput(sessionId, input.tool, input.callID)).toEqual(output.args)
      await hook["tool.execute.before"](input, output)
      const result = { title: "fixture", output: "unchanged", metadata: {} }
      await hook["tool.execute.after"](input, result)
      expect(result.output).toBe("unchanged")
      expect(getToolInput(sessionId, input.tool, input.callID)).toBeNull()
      expect(claude).not.toHaveBeenCalled()
      expect(extended).not.toHaveBeenCalled()
    } finally {
      hook.dispose()
      extended.mockRestore()
      claude.mockRestore()
    }
  })
})
