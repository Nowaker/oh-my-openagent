import assert from "node:assert/strict"
import { existsSync, readFileSync, watch, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ParityProbe } from "./contracts"
import { phase8Turn, receipt, toolCount } from "./phase8-turn"

const fileBody = "PHASE8_TOOL_VIEW_BODY"
const guardLine = "[bash-file-read-guard] warned on bash file read command"

export const phase8ToolViewProbes: readonly ParityProbe[] = [
  {
    id: "hooks-bash-file-read-guard",
    label: "A v1 hook written for bash fires on a v2 shell call, and the shell still runs its native arguments",
    async run(context) {
      let guardFired = false
      const result = await phase8Turn(context, {
        id: "hooks-bash-file-read-guard",
        prompt: "Print note.txt with the shell.",
        prepare(sandbox) {
          writeFileSync(join(sandbox.project, "note.txt"), `${fileBody}\n`)
        },
        handler: (project) => (request) =>
          toolCount(request) === 0 && request.tools?.some((tool) => tool.function.name === "shell")
            ? {
                kind: "tools",
                calls: [{ id: "call_cat", name: "shell", args: { command: "cat note.txt", workdir: project } }],
              }
            : { kind: "text", text: "Tool view fixture done." },
        async inspect(host, sessionID) {
          const directory = host.sandbox.env.TMPDIR
          const log = join(directory, "oh-my-opencode.log")
          const logged = () =>
            existsSync(log) &&
            readFileSync(log, "utf8")
              .split("\n")
              .some((line) => line.includes(guardLine) && line.includes(sessionID))
          const seen = Promise.withResolvers<true>()
          const watcher = watch(directory, () => {
            if (logged()) seen.resolve(true)
          })
          try {
            if (logged()) seen.resolve(true)
            guardFired = await context.harness
              .within(seen.promise, 15000, "bash-file-read-guard log line")
              .catch(() => logged())
          } finally {
            watcher.close()
          }
        },
      })
      const shell = result.tools.find((tool) => tool.name === "shell")
      const text = JSON.stringify(shell?.state ?? null)
      receipt(result, "tool-view-receipt.json", { guardFired, status: shell?.state.status, text })
      assert.equal(result.terminal, "session.execution.succeeded", "Shell turn failed")
      assert.equal(shell?.state.status, "completed", `shell did not complete: ${text}`)
      assert.ok(text.includes(fileBody), "shell output lacks the file body: native arguments were not restored")
      assert.ok(guardFired, "bash-file-read-guard never saw the v2 shell call as bash")
      return { status: "pass", detail: "bash-file-read-guard fired on a v2 shell cat; the shell returned the file" }
    },
  },
]
