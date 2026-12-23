import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, test } from "bun:test"

import { __resetServerBinaryResolutionCacheForTests } from "../lsp/server-installation.js"
import { contextFor, createTypescriptProjects } from "../lsp/typescript-project-test-support.js"
import { disposeDefaultLspManager } from "../lsp/manager.js"
import { runWithRequestContext } from "../request-context.js"
import { executeLspDiagnostics } from "./diagnostics.js"
import { diagnosticsText } from "./diagnostics-text.js"

const fixture = join(dirname(fileURLToPath(import.meta.url)), "..", "lsp", "fixtures", "workspace-edit-server.mjs")
const projects = createTypescriptProjects("lsp-unconfirmed-")
const path = process.env["PATH"]
const node = Bun.which("node") ?? process.execPath

afterEach(async () => {
  await disposeDefaultLspManager()
  if (path !== undefined) process.env["PATH"] = path
  __resetServerBinaryResolutionCacheForTests()
  projects.cleanup()
})

const finding = {
  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
  message: "unused",
  severity: 2 as const,
}

/** Runs the tool on `file` in a project where the only installed server is `serverId`, answering every pull with `items`. */
async function check(
  serverId: string,
  file: string,
  items: readonly unknown[],
  command: readonly string[] = [node, fixture],
  behavior: Record<string, unknown> = {
    capabilities: { diagnosticProvider: {} },
    diagnosticResponses: [{ report: { kind: "full", items } }],
  },
) {
  const root = projects.makeProject()
  const scenario = join(root, "scenario.json")
  writeFileSync(join(root, file), "export {}\n")
  writeFileSync(join(root, "events.jsonl"), "")
  writeFileSync(scenario, JSON.stringify(behavior))
  mkdirSync(join(root, "home-config"))
  writeFileSync(
    contextFor(root).userConfigPath,
    JSON.stringify({
      lsp: {
        [serverId]: { command: [...command, scenario, join(root, "events.jsonl")], extensions: [".ts", ".js"] },
      },
    }),
  )
  process.env["PATH"] = join(root, "definitely-empty")
  __resetServerBinaryResolutionCacheForTests()
  const result = await runWithRequestContext(contextFor(root), () =>
    executeLspDiagnostics({ filePath: join(root, file) }),
  )
  return result.content.map(({ text }) => text).join("\n")
}

describe("lsp_diagnostics never calls an unchecked file clean", () => {
  test("#given a TypeScript file only a linter can check #when it reports nothing #then the answer says types were not checked", async () => {
    const text = await check("eslint", "a.ts", [])
    expect(text).not.toContain("No diagnostics found")
    expect(text).toContain("types were not checked")
  })

  test("#given a TypeScript file only a linter can check #when it reports a problem #then the problem and the missing type check are both told", async () => {
    const text = await check("eslint", "a.ts", [finding])
    expect(text).toContain("unused")
    expect(text).toContain("types were not checked")
  })

  test.each([
    ["eslint", "a.js"],
    ["typescript", "a.ts"],
  ])("#given %s checking %s #when it reports nothing #then the file is clean", async (serverId, file) => {
    expect(await check(serverId, file, [])).toBe("No diagnostics found")
  })

  test("#given a server that dies #when a file is checked #then the failure does not read as a defect in the file", async () => {
    await expect(check("typescript", "a.ts", [], [node, "-e", "process.exit(3)"])).rejects.toThrow(
      /^Not confirmed clean: /,
    )
  })

  test("#given tsserver that rejects the check #when a file is checked #then the failure does not read as a defect in the file", async () => {
    const capabilities = { executeCommandProvider: { commands: ["typescript.tsserverRequest"] } }

    await expect(
      check("typescript", "a.ts", [], [node, fixture], { capabilities, tsserver: { onlyFile: "/elsewhere.ts" } }),
    ).rejects.toThrow(/^Not confirmed clean: No Project/)
  })

  test("#given a server that never answered #then the text is not the clean one", () => {
    const text = diagnosticsText(
      { items: [], unanswered: true },
      { serverId: "marksman", filePath: "/x/a.md", severity: "all" },
    )
    expect(text).not.toContain("No diagnostics found")
    expect(text).toContain("marksman")
  })
})
