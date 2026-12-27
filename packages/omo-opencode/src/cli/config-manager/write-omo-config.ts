import { existsSync, readFileSync } from "node:fs"

import { resolveOmoConfigPaths, resolveUserOmoConfigPath, updateOmoConfig } from "@oh-my-opencode/omo-config-core"

import { parseJsonc } from "../../shared"
import { runOpenCodeStartupMigration } from "../../startup-migration"
import type { ConfigMergeResult, InstallConfig } from "../types"
import { deepMergeRecord } from "./deep-merge-record"
import { formatErrorWithSuggestion } from "./format-error-with-suggestion"
import { generateOmoConfig } from "./generate-omo-config"

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

/** The `[opencode]` block of the user file the loader reads, `omo.json` or `omo.jsonc`; `updateOmoConfig` writes the same one. */
function existingOpenCodeConfig(): Record<string, unknown> {
  const path = resolveOmoConfigPaths({ cwd: process.cwd() }).find(({ scope }) => scope === "user")?.path
  if (path === undefined || !existsSync(path)) return {}
  const document = parseJsonc<Record<string, unknown>>(readFileSync(path, "utf-8"))
  return record(document["[opencode]"])
}

export type WriteOmoConfigOptions = {
  /** Line sink for the migration report; defaults to console.log. Tests inject a collector. */
  readonly output?: (line: string) => void
}

export function writeOmoConfig(installConfig: InstallConfig, options: WriteOmoConfigOptions = {}): ConfigMergeResult {
  const output = options.output ?? console.log
  const targetPath = resolveUserOmoConfigPath()
  let writtenPath = targetPath
  try {
    const migration = runOpenCodeStartupMigration({
      afterMigrations: () => {
        const generated = generateOmoConfig(installConfig)
        const merged = deepMergeRecord(generated, existingOpenCodeConfig())
        const result = updateOmoConfig({
          edits: [{ path: ["[opencode]"], value: merged }],
          scope: "user",
        })
        writtenPath = result.path
      },
      cwd: process.cwd(),
    })
    if (migration.error !== undefined) {
      return { success: false, configPath: targetPath, error: migration.error }
    }
    if (migration.notImportedKeys.length > 0) {
      const backups = migration.legacyBackupPaths.length === 0 ? "" : ` Backup: ${migration.legacyBackupPaths.join(", ")}`
      output(`Legacy configuration keys not imported: ${migration.notImportedKeys.join(", ")}.${backups}`)
    }
    if (migration.sourcesLeftInPlace.length > 0)
      output(`Legacy configuration left in place, no longer read: ${migration.sourcesLeftInPlace.join(", ")}`)
    if (migration.sourcesBehindLink.length > 0)
      output(
        `Legacy configuration kept, managed through a linked folder, no longer read: ${migration.sourcesBehindLink.join(", ")}`,
      )
    return { success: true, configPath: writtenPath }
  } catch (error) {
    return {
      success: false,
      configPath: writtenPath,
      error: formatErrorWithSuggestion(error, "write unified OMO config"),
    }
  }
}
