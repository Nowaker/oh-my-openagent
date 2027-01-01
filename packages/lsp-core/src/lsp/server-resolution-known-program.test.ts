import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { runWithRequestContext } from "../request-context.js"
import { __resetServerBinaryResolutionCacheForTests } from "./server-installation.js"
import { findServerForExtension } from "./server-resolution.js"
import { NATIVE_TYPESCRIPT_SETTINGS } from "./transport-protocol.js"
import {
  contextFor,
  createTypescriptProjects,
  installTypescript,
  writeExecutable,
} from "./typescript-project-test-support.js"

const projects = createTypescriptProjects("lsp-known-program-")
let previousPath: string | undefined
let previousMemoryLimit: string | undefined

beforeEach(() => {
  previousPath = process.env["PATH"]
  process.env["PATH"] = ""
  previousMemoryLimit = process.env["GOMEMLIMIT"]
  delete process.env["GOMEMLIMIT"]
  __resetServerBinaryResolutionCacheForTests()
})

afterEach(() => {
  if (previousPath === undefined) delete process.env["PATH"]
  else process.env["PATH"] = previousPath
  if (previousMemoryLimit === undefined) delete process.env["GOMEMLIMIT"]
  else process.env["GOMEMLIMIT"] = previousMemoryLimit
  projects.cleanup()
  __resetServerBinaryResolutionCacheForTests()
})

/** An npm package with one program, linked into `.bin` the way npm and bun do it. */
function install(root: string, name: string, program: string, entry: string): string {
  const packageDir = join(root, "node_modules", name)
  const file = join(packageDir, entry)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name, bin: { [program]: `./${entry}` } }))
  writeFileSync(file, "#!/usr/bin/env node\n")
  chmodSync(file, 0o755)
  const link = join(root, "node_modules", ".bin", program)
  mkdirSync(dirname(link), { recursive: true })
  symlinkSync(file, link)
  return link
}

const installTypescript7 = (root: string) => install(root, "typescript", "tsc", "bin/tsc")
const installTypescriptServer = (root: string) =>
  install(root, "typescript-language-server", "typescript-language-server", "lib/cli.mjs")

function configure(path: string, entry: object): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ lsp: { typescript: entry } }))
}

function resolved(root: string, extension = ".ts") {
  const result = runWithRequestContext(contextFor(root), () => findServerForExtension(extension))
  if (result.status !== "found") throw new Error(`expected a found server, got ${result.status}`)
  return result.server
}

describe.skipIf(process.platform === "win32")("which servers may be ended without a word", () => {
  it.each([
    ["TypeScript 7", installTypescript7, ".ts", NATIVE_TYPESCRIPT_SETTINGS],
    ["typescript-language-server", installTypescriptServer, ".ts", undefined],
    [
      "pyright",
      (root: string) => install(root, "pyright", "pyright-langserver", "langserver.index.js"),
      ".py",
      undefined,
    ],
  ] as const)(
    "#given %s from its package #when nothing is configured #then it may",
    (_name, installIt, extension, settings) => {
      const root = projects.makeProject()
      installIt(root)
      // basedpyright comes first for Python where it is installed; it is not here.
      const server = resolved(root, extension)
      expect(server.leavesNothingHalfWritten).toBe(true)
      expect(server.settings).toEqual(settings)
    },
  )

  it("#given a shim in place of the program #when resolved #then it may not, since it can start anything", () => {
    const root = projects.makeProject()
    installTypescript(join(root, "node_modules"), 7)
    expect(resolved(root).leavesNothingHalfWritten).toBeUndefined()

    const other = projects.makeProject()
    writeExecutable(join(other, "node_modules", ".bin", "typescript-language-server"))
    expect(resolved(other).leavesNothingHalfWritten).toBeUndefined()
  })

  it.each([
    ["a command", (link: string) => ({ command: [link, "--stdio"], extensions: [".ts"] })],
    ["the environment", () => ({ env: { NODE_OPTIONS: "--require ./own.js" } })],
    ["options", () => ({ initialization: { disableAutomaticTypingAcquisition: false } })],
  ])(
    "#given %s of the user's own #when resolved #then it may not, and it is told nothing about TypeScript",
    (_name, entry) => {
      for (const installIt of [installTypescript7, installTypescriptServer]) {
        const root = projects.makeProject()
        const link = installIt(root)
        configure(contextFor(root).userConfigPath, entry(link))
        const server = resolved(root)
        expect(server.leavesNothingHalfWritten).toBeUndefined()
        expect(server.settings).toBeUndefined()
      }
    },
  )

  it("#given a project that changes the options #when resolved #then it may not", () => {
    const root = projects.makeProject()
    installTypescript7(root)
    configure(join(root, ".codex", "lsp-client.json"), {
      initialization: { userPreferences: { disableAutomaticTypeAcquisition: false } },
    })
    const server = resolved(root)
    expect(server.leavesNothingHalfWritten).toBeUndefined()
    expect(server.settings).toBeUndefined()
  })
})

describe.skipIf(process.platform === "win32")("the memory limit of TypeScript 7's server", () => {
  it("#given nothing configured #when resolved #then only TypeScript 7's own server gets one", () => {
    const native = projects.makeProject()
    installTypescript7(native)
    expect(resolved(native).env).toEqual({ GOMEMLIMIT: "3GiB" })

    const other = projects.makeProject()
    installTypescriptServer(other)
    expect(resolved(other).env).toBeUndefined()
  })

  it("#given a limit in the daemon's own environment #when resolved #then that one stays", () => {
    process.env["GOMEMLIMIT"] = "8GiB"
    const root = projects.makeProject()
    installTypescript7(root)
    expect(resolved(root).env).toBeUndefined()
  })

  it.each([
    ["the environment", { env: { GOMEMLIMIT: "6GiB" } }, { GOMEMLIMIT: "6GiB" }],
    ["options", { initialization: { userPreferences: {} } }, undefined],
  ])("#given %s of the user's own #when resolved #then nothing is added", (_name, entry, env) => {
    const root = projects.makeProject()
    installTypescript7(root)
    configure(contextFor(root).userConfigPath, entry)
    expect(resolved(root).env).toEqual(env)
  })
})
