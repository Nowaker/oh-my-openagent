import { posix } from "node:path"

import { collectMigrationEdits } from "@oh-my-opencode/omo-config-core"

import { BEHIND_LINK_PREFIX, LEFT_IN_PLACE_PREFIX, NOT_IMPORTED_PREFIX } from "../config-migration"
import { runOpenCodeStartupMigration } from "../startup-migration"

export type ConfigMigrateOptions = {
  readonly cwd?: string
  readonly dryRun?: boolean
  readonly environment?: Readonly<Record<string, string | undefined>>
  readonly json?: boolean
  readonly output?: (line: string) => void
}

type MigrationReport = {
  readonly diagnostics: readonly string[]
  readonly movePlan: readonly { readonly from: string; readonly to: string }[]
  readonly status: string
  readonly targetBackupPath?: string
  readonly targetPath?: string
  /** The settings the migration carries, by dotted key. Never their values, which can hold prompts and keys. */
  readonly settings?: readonly string[]
}

function reports(result: ReturnType<typeof runOpenCodeStartupMigration>): readonly MigrationReport[] {
  return result.results.map((entry) => ({
    diagnostics: entry.diagnostics,
    movePlan: entry.preview?.backupMoves ?? [],
    status: entry.status,
    ...(entry.targetBackupPath === undefined ? {} : { targetBackupPath: entry.targetBackupPath }),
    ...(entry.preview === undefined
      ? {}
      : {
          targetPath: entry.preview.targetPath,
          settings: collectMigrationEdits(entry.preview.transform).map(({ path }) => path.join(".")),
        }),
  }))
}

function diagnosticLine(diagnostic: string): string {
  return [BEHIND_LINK_PREFIX, LEFT_IN_PLACE_PREFIX, NOT_IMPORTED_PREFIX].some((prefix) => diagnostic.startsWith(prefix))
    ? diagnostic
    : `conflict: ${diagnostic}`
}

function printText(report: readonly MigrationReport[], output: (line: string) => void): void {
  for (const entry of report) {
    output(`status: ${entry.status}`)
    if (entry.targetPath !== undefined) output(`target: ${entry.targetPath}`)
    if (entry.targetBackupPath !== undefined) output(`backup: ${entry.targetBackupPath}`)
    if (entry.settings !== undefined) output(`settings: ${entry.settings.join(", ")}`)
    if (entry.movePlan.length > 0) output(`move-plan: ${JSON.stringify(entry.movePlan, null, 2)}`)
    for (const diagnostic of entry.diagnostics) output(diagnosticLine(diagnostic))
  }
}

export function runConfigMigrate(options: ConfigMigrateOptions = {}): number {
  const environment = options.environment ?? process.env
  const homeDir = environment["HOME"] ?? environment["USERPROFILE"]
  const output = options.output ?? console.log
  const result = runOpenCodeStartupMigration({
    cwd: options.cwd ?? process.cwd(),
    dryRun: options.dryRun ?? false,
    environment,
    ...(homeDir === undefined ? {} : { env: { HOME: homeDir }, homeDir }),
    pathOperations: posix,
  })
  const report = reports(result)
  const response = {
    dryRun: options.dryRun ?? false,
    error: result.error,
    journalResumed: result.journalResumed,
    migratedFrom: result.migratedFrom,
    migrations: report,
    ...(result.resumedDiagnostics === undefined ? {} : { resumedDiagnostics: result.resumedDiagnostics }),
    skippedConflictCount: result.skippedConflictCount,
    targetBackupPaths: result.targetBackupPaths,
  }

  if (options.json) {
    output(JSON.stringify(response, null, 2))
  } else if (result.error !== undefined) {
    output(`Configuration migration failed: ${result.error}`)
  } else {
    if (result.journalResumed) output("Recovered pending migration journal.")
    if (result.resumedTargetBackupPath !== undefined) output(`backup: ${result.resumedTargetBackupPath}`)
    for (const diagnostic of result.resumedDiagnostics ?? []) output(diagnosticLine(diagnostic))
    if (result.journalResumed) for (const path of result.legacyBackupPaths) output(`backup: ${path}`)
    printText(report, output)
    if (report.every((entry) => entry.status === "skipped" && entry.diagnostics.length === 0))
      output("Nothing to migrate.")
  }
  return result.error === undefined ? 0 : 1
}
