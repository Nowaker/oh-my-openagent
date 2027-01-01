import { existsSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

import { contextCwd } from "../request-context.js"
import { getDisabledServerIds, getMergedServers, type ServerWithSource } from "./config-loader.js"
import { withHostJsRuntime } from "./host-js-runtime.js"
import { isProgramOf } from "./known-program.js"
import { nativeTypescriptCommand, nativeTypescriptSearchDirectory } from "./native-typescript.js"
import { BUILTIN_SERVERS, LSP_INSTALL_HINTS } from "./server-definitions.js"
import { isServerInstalled, resolveServerBinary } from "./server-installation.js"
import { NATIVE_TYPESCRIPT_SETTINGS } from "./transport-protocol.js"
import type { ServerLookupResult } from "./types.js"

/**
 * Replaces the command name with the absolute binary path so the client spawns the exact
 * binary that was resolved -- in particular a repo-local one that is absent from PATH.
 */
function withResolvedCommand(command: string[], binaryPath: string): string[] {
  return [binaryPath, ...command.slice(1)]
}

/**
 * Built-in servers that only belong to projects carrying one of these markers. `deno lsp`
 * handles the same extensions as the TypeScript server, so without the gate a machine with
 * Deno installed but no TypeScript server routes every Node/Bun file to Deno, which reports
 * bogus diagnostics for npm imports. A server the user configures explicitly is never gated.
 */
export const BUILTIN_SERVER_PROJECT_MARKERS: Readonly<Record<string, readonly string[]>> = {
  deno: ["deno.json", "deno.jsonc"],
}

/** Walks from `start` up to the repository root (a `.git` entry) looking for any marker. */
export function hasProjectMarker(start: string, markers: readonly string[]): boolean {
  let current = resolve(start)
  while (true) {
    if (markers.some((marker) => existsSync(join(current, marker)))) return true
    if (existsSync(join(current, ".git"))) return false
    const parent = dirname(current)
    if (parent === current) return false
    current = parent
  }
}

function isApplicable(server: ServerWithSource, workingDirectory: string): boolean {
  if (server.source !== "builtin") return true
  const markers = BUILTIN_SERVER_PROJECT_MARKERS[server.id]
  return markers === undefined || hasProjectMarker(workingDirectory, markers)
}

function applicableServers(workingDirectory: string): ServerWithSource[] {
  return getMergedServers().filter((server) => isApplicable(server, workingDirectory))
}

/**
 * The servers that leave nothing half-written on disk whenever they end, by the npm package they come from.
 * Checked in their sources (December 2026): pyright writes nothing by itself, and the TypeScript ones only to the
 * cache of their type downloads, which our default start turns off. Not cleared are basedpyright, which writes
 * its baseline straight into the project, gopls and rust-analyzer, which run `go` and `cargo`, and jdtls, which
 * saves its workspace when it is shut down. clangd replaces its files safely, but a bare binary cannot be told.
 */
const PACKAGES_LEAVING_NOTHING_HALF_WRITTEN: Readonly<Record<string, string>> = {
  typescript: "typescript-language-server",
  pyright: "pyright",
}

/**
 * Lets TypeScript 7's server collect its garbage before it is far above what it needs: it grew from 2.9 to 5.6 GB
 * after a few edits, and to 3.9 with this. A target and not a cap, paid for with slower answers after an edit.
 */
const NATIVE_TYPESCRIPT_MEMORY_LIMIT = { GOMEMLIMIT: "3GiB" }

/** No config file changed how the server is started: neither its command nor its environment nor its options. */
function startsByDefault(server: ServerWithSource): boolean {
  return server.inheritsBuiltinCommand && server.env === undefined && server.configuredInitialization === undefined
}

function usesBuiltinCommand(id: string, command: string[]): boolean {
  const builtin = BUILTIN_SERVERS[id]?.command
  return (
    builtin !== undefined &&
    builtin.length === command.length &&
    builtin.every((part, index) => part === command[index])
  )
}

/**
 * Picks the server for `ext`. `targetPath` is the file or directory being served; when given, a
 * TypeScript 7 compiler is looked up from that target's project instead of the request cwd, so a
 * monorepo package on TypeScript 7 is served by its own `tsc` while the session sits at the root.
 */
export function findServerForExtension(ext: string, targetPath?: string): ServerLookupResult {
  const workingDirectory = contextCwd()
  const servers = applicableServers(workingDirectory)
  const searchDirectory = nativeTypescriptSearchDirectory(targetPath, workingDirectory)

  for (const server of servers) {
    if (!server.extensions.includes(ext)) continue
    const nativeTypescript = nativeTypescriptCommand(server, searchDirectory)
    if (nativeTypescript !== null) {
      const [tsc = ""] = nativeTypescript
      const known = startsByDefault(server) && isProgramOf("typescript", "tsc", tsc)
      // The builtin initialization is typescript-language-server's option set; tsc gets only
      // what a config file supplied.
      return {
        status: "found",
        server: {
          id: server.id,
          command: withHostJsRuntime(server.id, nativeTypescript),
          extensions: server.extensions,
          priority: server.priority,
          ...(server.env === undefined ? {} : { env: server.env }),
          ...(server.configuredInitialization === undefined ? {} : { initialization: server.configuredInitialization }),
          ...(startsByDefault(server) ? { settings: NATIVE_TYPESCRIPT_SETTINGS } : {}),
          ...(startsByDefault(server) && process.env["GOMEMLIMIT"] === undefined
            ? { env: { ...NATIVE_TYPESCRIPT_MEMORY_LIMIT } }
            : {}),
          ...(known ? { leavesNothingHalfWritten: true as const } : {}),
        },
      }
    }
    const binaryPath = resolveServerBinary(server.command, workingDirectory)
    if (binaryPath !== null) {
      const [program = ""] = server.command
      const packageName = startsByDefault(server) ? PACKAGES_LEAVING_NOTHING_HALF_WRITTEN[server.id] : undefined
      const known = packageName !== undefined && isProgramOf(packageName, program, binaryPath)
      const resolvedServer = {
        id: server.id,
        command: usesBuiltinCommand(server.id, server.command)
          ? withHostJsRuntime(server.id, withResolvedCommand(server.command, binaryPath))
          : withResolvedCommand(server.command, binaryPath),
        extensions: server.extensions,
        priority: server.priority,
      }
      if (server.env !== undefined) {
        return {
          status: "found",
          server: {
            ...resolvedServer,
            env: server.env,
            ...(server.initialization === undefined ? {} : { initialization: server.initialization }),
          },
        }
      }
      return {
        status: "found",
        server: {
          ...resolvedServer,
          ...(server.initialization === undefined ? {} : { initialization: server.initialization }),
          ...(known ? { leavesNothingHalfWritten: true as const } : {}),
        },
      }
    }
  }

  for (const server of servers) {
    if (server.extensions.includes(ext)) {
      const installHint = LSP_INSTALL_HINTS[server.id] ?? `Install '${server.command[0]}' and ensure it's in your PATH`
      return {
        status: "not_installed",
        server: {
          id: server.id,
          command: server.command,
          extensions: server.extensions,
        },
        installHint,
      }
    }
  }

  return notConfiguredLookup(ext, servers)
}

type NotConfiguredLookup = Extract<ServerLookupResult, { status: "not_configured" }>

/**
 * The `not_configured` lookup {@link findServerForExtension} gives an extension no merged server claims,
 * decided from config alone (no binary probing); undefined when some server claims it.
 */
export function unclaimedExtensionLookup(ext: string): NotConfiguredLookup | undefined {
  const servers = applicableServers(contextCwd())
  return servers.some((server) => server.extensions.includes(ext)) ? undefined : notConfiguredLookup(ext, servers)
}

function notConfiguredLookup(ext: string, servers: readonly { readonly id: string }[]): NotConfiguredLookup {
  return {
    status: "not_configured",
    extension: ext,
    availableServers: [...new Set(servers.map((s) => s.id))],
  }
}

export interface ServerStatus {
  id: string
  installed: boolean
  extensions: string[]
  disabled: boolean
  source: string
  priority: number
}

export function getAllServers(): ServerStatus[] {
  const servers = getMergedServers()
  const disabled = getDisabledServerIds()
  const workingDirectory = contextCwd()
  const nativeSearchDirectory = nativeTypescriptSearchDirectory(undefined, workingDirectory)

  const result: ServerStatus[] = []
  const seen = new Set<string>()

  for (const server of servers) {
    if (seen.has(server.id)) continue
    result.push({
      id: server.id,
      installed:
        isServerInstalled(server.command, workingDirectory) ||
        nativeTypescriptCommand(server, nativeSearchDirectory) !== null,
      extensions: server.extensions,
      disabled: false,
      source: server.source,
      priority: server.priority,
    })
    seen.add(server.id)
  }

  for (const id of disabled) {
    if (seen.has(id)) continue
    const builtin = BUILTIN_SERVERS[id]
    result.push({
      id,
      installed: builtin ? isServerInstalled(builtin.command, workingDirectory) : false,
      extensions: builtin?.extensions ?? [],
      disabled: true,
      source: "disabled",
      priority: 0,
    })
  }

  return result
}
