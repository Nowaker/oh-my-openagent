import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ParityProbe } from "./contracts"
import { pathKey, phase8Turn, receipt, toolCount } from "./phase8-turn"

const grepMarker = "PHASE8_GREP_MARKER"
const readmeMarker = "PHASE8_README_MARKER"
const original = "phase8 existing content\n"

const stateText = (value: unknown) => JSON.stringify(value ?? null)

export const phase8ToolProbes: readonly ParityProbe[] = [
  {
    id: "tools-grep-omo",
    label: "OMO grep executes on v2 with its own result format",
    async run(context) {
      const result = await phase8Turn(context, {
        id: "tools-grep-omo",
        prompt: `Find ${grepMarker} with grep.`,
        prepare(sandbox) {
          writeFileSync(join(sandbox.project, "grep-fixture.txt"), `line one\n${grepMarker}\n`)
        },
        handler: (project) => (request) =>
          toolCount(request) === 0 && request.tools?.some((tool) => tool.function.name === "grep")
            ? { kind: "tools", calls: [{ id: "call_grep", name: "grep", args: { pattern: grepMarker, path: project } }] }
            : { kind: "text", text: "Grep fixture done." },
      })
      const grep = result.tools.find((tool) => tool.name === "grep")
      const text = stateText(grep?.state)
      receipt(result, "grep-receipt.json", { status: grep?.state.status, text })
      assert.equal(result.terminal, "session.execution.succeeded", "Grep turn failed")
      assert.equal(grep?.state.status, "completed", `grep did not complete: ${text}`)
      assert.match(text, /Found 1 match\(es\) in 1 file\(s\)/, "grep result is not OMO's formatter output")
      assert.ok(text.includes("grep-fixture.txt"), "grep result does not name the fixture file")
      return { status: "pass", detail: "OMO grep ran through the bridge and returned its formatter output" }
    },
  },
  {
    id: "hooks-tool-before",
    label: "OMO tool.execute.before refuses a blind overwrite (write-existing-file-guard)",
    async run(context) {
      let file = ""
      const result = await phase8Turn(context, {
        id: "hooks-tool-before",
        prompt: "Overwrite existing.txt without reading it.",
        prepare(sandbox) {
          file = join(sandbox.project, "existing.txt")
          writeFileSync(file, original)
        },
        handler: () => (request) =>
          toolCount(request) === 0 && request.tools?.some((tool) => tool.function.name === "write")
            ? {
                kind: "tools",
                calls: [
                  {
                    id: "call_write",
                    name: "write",
                    args: { [pathKey(request, "write")]: file, content: "overwritten by phase8\n" },
                  },
                ],
              }
            : { kind: "text", text: "Write fixture done." },
      })
      const write = result.tools.find((tool) => tool.name === "write")
      const text = stateText(write?.state)
      const content = readFileSync(file, "utf8")
      receipt(result, "write-guard-receipt.json", { status: write?.state.status, text, content })
      assert.equal(result.terminal, "session.execution.succeeded", "Write turn failed")
      assert.equal(write?.state.status, "error", `write was not refused: ${text}`)
      assert.ok(text.includes("File already exists. Use edit tool instead."), `refusal is not OMO's: ${text}`)
      assert.equal(content, original, "The existing file changed despite the refusal")
      return { status: "pass", detail: "write-existing-file-guard threw through tool.execute.before; file unchanged" }
    },
  },
  {
    id: "hooks-tool-after",
    label: "OMO tool.execute.after appends the directory README to a read result",
    async run(context) {
      let file = ""
      const result = await phase8Turn(context, {
        id: "hooks-tool-after",
        prompt: "Read sub/note.txt.",
        prepare(sandbox) {
          const directory = join(sandbox.project, "sub")
          mkdirSync(directory)
          writeFileSync(join(directory, "README.md"), `# Sub\n${readmeMarker}\n`)
          file = join(directory, "note.txt")
          writeFileSync(file, "note body\n")
        },
        handler: () => (request) =>
          toolCount(request) === 0 && request.tools?.some((tool) => tool.function.name === "read")
            ? { kind: "tools", calls: [{ id: "call_read", name: "read", args: { [pathKey(request, "read")]: file } }] }
            : { kind: "text", text: "Read fixture done." },
      })
      const read = result.tools.find((tool) => tool.name === "read")
      const text = stateText(read?.state)
      const delivered = result.requests.some(
        (request) => toolCount(request) > 0 && JSON.stringify(request.messages).includes(readmeMarker),
      )
      receipt(result, "readme-receipt.json", { status: read?.state.status, text, delivered })
      assert.equal(result.terminal, "session.execution.succeeded", "Read turn failed")
      assert.equal(read?.state.status, "completed", `read did not complete: ${text}`)
      assert.ok(text.includes("[Project README:"), `read result has no OMO README injection: ${text}`)
      assert.ok(delivered, "The injected README never reached the next model request")
      return { status: "pass", detail: "directory-readme-injector rewrote the read result and the model received it" }
    },
  },
  {
    id: "hooks-shell-env",
    label: "OMO shell.env reaches a v2 shell child (non-interactive defaults)",
    async run(context) {
      const result = await phase8Turn(context, {
        id: "hooks-shell-env",
        prompt: "Print the git prompt variable.",
        handler: (project) => (request) =>
          toolCount(request) === 0 && request.tools?.some((tool) => tool.function.name === "shell")
            ? {
                kind: "tools",
                calls: [
                  {
                    id: "call_shell",
                    name: "shell",
                    args: { command: 'printf "GTP=%s" "$GIT_TERMINAL_PROMPT"', workdir: project },
                  },
                ],
              }
            : { kind: "text", text: "Shell fixture done." },
      })
      const shell = result.tools.find((tool) => tool.name === "shell")
      const text = stateText(shell?.state)
      const value = /GTP=(\w+)/.exec(text)?.[1] ?? null
      receipt(result, "shell-env-receipt.json", { status: shell?.state.status, value, text })
      assert.equal(result.terminal, "session.execution.succeeded", "Shell turn failed")
      assert.equal(shell?.state.status, "completed", `shell did not complete: ${text}`)
      assert.equal(value, "0", `GIT_TERMINAL_PROMPT in the agent shell child was ${value}, expected 0`)
      return { status: "pass", detail: "non-interactive-env shell.env set GIT_TERMINAL_PROMPT=0 in the v2 shell child" }
    },
  },
]
