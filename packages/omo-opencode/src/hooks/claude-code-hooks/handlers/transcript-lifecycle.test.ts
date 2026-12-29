import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import type { PluginInput } from "@opencode-ai/plugin"
import { createClaudeCodeHooksHook } from "../claude-code-hooks-hook"
import { useEmptyHookConfig } from "./empty-hook-config.fixture"
import type { PluginConfig } from "../types"

const sessionId = "ses_transcript"
const transcript = `transcripts/${sessionId}.jsonl`
const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)

function exerciseHooks(config: PluginConfig = {}) {
  let messageReads = 0
  const hook = createClaudeCodeHooksHook({
    directory: process.cwd(),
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
    utimesSync(transcript, old, old)
    await fixture.hook.initialize()
    await fixture.delete()
    expect(readFileSync(transcript, "utf8")).toBe("original\n")
  })

  test("Stop receives the ordered JSONL and only startup and deletion remove eligible files", async () => {
    writeFileSync("reader.js", `const input = await Bun.stdin.json(); await Bun.write('received.jsonl', Bun.file(input.transcript_path));`)
    const command = `${JSON.stringify(process.execPath)} reader.js`
    writeFileSync("settings.json", JSON.stringify({ hooks: { Stop: [{ matcher: "NotATool", hooks: [{ type: "command", command }] }] } }))
    mkdirSync("transcripts")
    for (const name of ["ses_stale.jsonl", "foreign.jsonl"]) {
      const path = `transcripts/${name}`
      writeFileSync(path, "original\n")
      utimesSync(path, old, old)
    }
    writeFileSync("outside.jsonl", "outside\n")
    symlinkSync("../outside.jsonl", "transcripts/ses_link.jsonl")
    const fixture = exerciseHooks()

    await fixture.hook.initialize()
    expect(existsSync("transcripts/ses_stale.jsonl")).toBe(false)
    expect(existsSync("transcripts/foreign.jsonl")).toBe(true)
    expect(existsSync("transcripts/ses_link.jsonl")).toBe(true)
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
    expect(existsSync(transcript)).toBe(false)
  })

  test("unmatched PostToolUse records history without fetching a temporary transcript", async () => {
    writeFileSync("settings.json", JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Read", hooks: [{ type: "command", command: "true" }] }] } }))
    const fixture = exerciseHooks()
    await fixture.run()
    expect(existsSync(transcript)).toBe(true)
    expect(fixture.messageReads()).toBe(0)
  })

  test("retention does not traverse a symlinked transcript directory", async () => {
    writeFileSync("settings.json", JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "true" }] }] } }))
    mkdirSync("outside")
    writeFileSync(`outside/${sessionId}.jsonl`, "outside\n")
    utimesSync(`outside/${sessionId}.jsonl`, old, old)
    symlinkSync("outside", "transcripts", "dir")
    const fixture = exerciseHooks()

    await fixture.hook.initialize()
    await fixture.delete()
    expect(readFileSync(`outside/${sessionId}.jsonl`, "utf8")).toBe("outside\n")
  })
})
