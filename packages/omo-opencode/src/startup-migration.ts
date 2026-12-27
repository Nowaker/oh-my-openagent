import { posix } from "node:path"

import {
  runMigrations,
  type MigrationBatchRunResult,
  type MigrationBoundary,
  type MigrationClock,
  type MigrationEnvironment,
  type MigrationFileSystem,
  type MigrationRunResult,
} from "@oh-my-opencode/omo-config-core"

import {
  BEHIND_LINK_PREFIX,
  createLegacyConfigMigrationPlans,
  LEFT_IN_PLACE_PREFIX,
  NOT_IMPORTED_PREFIX,
  type ConfigMigrationDiscoveryFileSystem,
  type ConfigMigrationPathOperations,
} from "./config-migration"

export type OpenCodeStartupMigrationOptions = {
  readonly afterMigrations?: (results: readonly MigrationRunResult[]) => void
  readonly backupTimestamp?: string
  readonly clock?: MigrationClock
  readonly cwd: string
  readonly discoveryFileSystem?: ConfigMigrationDiscoveryFileSystem
  readonly dryRun?: boolean
  readonly environment?: Readonly<Record<string, string | undefined>>
  readonly env?: MigrationEnvironment
  readonly fileSystem?: MigrationFileSystem
  readonly homeDir?: string
  readonly isProcessAlive?: (pid: number) => boolean
  readonly onBoundary?: (boundary: MigrationBoundary) => void
  readonly pathOperations?: ConfigMigrationPathOperations
  readonly pid?: number
  readonly platform?: NodeJS.Platform
}

export type OpenCodeStartupMigrationResult = {
  readonly error?: string
  readonly journalResumed: boolean
  /** Where each migrated legacy source was backed up, so dropped keys can point somewhere. */
  readonly legacyBackupPaths: readonly string[]
  readonly migratedFrom: readonly string[]
  /** Legacy top-level keys the transform could not map into the unified config (#10957). */
  readonly notImportedKeys: readonly string[]
  /** Legacy files that stay where they are although OMO no longer reads them. */
  readonly sourcesLeftInPlace: readonly string[]
  /** Legacy files that were kept because a linked folder leads to them: something else manages them. */
  readonly sourcesBehindLink: readonly string[]
  readonly reloadRequired: boolean
  readonly results: readonly MigrationRunResult[]
  readonly skippedConflictCount: number
  /** Every pre-write copy of an existing target this run kept, including one a resumed journal kept. */
  readonly targetBackupPaths: readonly string[]
  readonly resumedTargetBackupPath?: string
  /** What an interrupted run had to say; `results` holds only this run's. */
  readonly resumedDiagnostics?: readonly string[]
}

function homeDirectory(options: OpenCodeStartupMigrationOptions): string {
  const environment = options.environment ?? process.env
  return options.homeDir ?? environment["HOME"] ?? environment["USERPROFILE"] ?? ""
}

function uniqueSources(results: readonly MigrationRunResult[]): readonly string[] {
  return [
    ...new Set(
      results.flatMap((result) =>
        result.status === "migrated"
          ? [...(result.preview?.backupMoves.map((move) => move.from) ?? []), ...(result.preview?.importedInPlace ?? [])]
          : [],
      ),
    ),
  ].sort()
}

function reported(diagnostics: readonly string[], prefix: string): readonly string[] {
  const values = new Set(
    diagnostics.filter((diagnostic) => diagnostic.startsWith(prefix)).map((diagnostic) => diagnostic.slice(prefix.length)),
  )
  return [...values].sort()
}

function legacyBackupPaths(batch: MigrationBatchRunResult): readonly string[] {
  return [
    ...new Set([
      ...(batch.resumedSourceBackupPaths ?? []),
      ...batch.results.flatMap((result) =>
        result.status === "migrated" ? (result.preview?.backupMoves.map((move) => move.to) ?? []) : [],
      ),
    ]),
  ].sort()
}

export function runOpenCodeStartupMigration(options: OpenCodeStartupMigrationOptions): OpenCodeStartupMigrationResult {
  const homeDir = homeDirectory(options)
  if (homeDir.length === 0) {
    return {
      error: "Cannot migrate configuration because no home directory is available",
      journalResumed: false,
      legacyBackupPaths: [],
      migratedFrom: [],
      notImportedKeys: [],
      sourcesLeftInPlace: [],
      sourcesBehindLink: [],
      reloadRequired: false,
      results: [],
      skippedConflictCount: 0,
      targetBackupPaths: [],
    }
  }

  try {
    const batch = runMigrations({
      ...(options.afterMigrations === undefined ? {} : { afterMigrations: options.afterMigrations }),
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.fileSystem === undefined ? {} : { fileSystem: options.fileSystem }),
      ...(options.dryRun === undefined ? {} : { dryRun: options.dryRun }),
      ...(options.isProcessAlive === undefined ? {} : { isProcessAlive: options.isProcessAlive }),
      ...(options.onBoundary === undefined ? {} : { onBoundary: options.onBoundary }),
      ...(options.pid === undefined ? {} : { pid: options.pid }),
      discover: () =>
        createLegacyConfigMigrationPlans({
          ...(options.backupTimestamp === undefined ? {} : { backupTimestamp: options.backupTimestamp }),
          cwd: options.cwd,
          ...(options.discoveryFileSystem === undefined ? {} : { fileSystem: options.discoveryFileSystem }),
          environment: options.environment ?? process.env,
          homeDir,
          pathOperations: options.pathOperations ?? posix,
          ...(options.platform === undefined ? {} : { platform: options.platform }),
        }),
    })
    const migratedFrom = uniqueSources(batch.results)
    const diagnostics = [
      ...(batch.resumedDiagnostics ?? []),
      ...batch.results.flatMap((result) => result.diagnostics),
    ]
    const targetBackupPaths = [
      ...(batch.resumedTargetBackupPath === undefined ? [] : [batch.resumedTargetBackupPath]),
      ...batch.results.flatMap((result) => (result.targetBackupPath === undefined ? [] : [result.targetBackupPath])),
    ]
    return {
      journalResumed: batch.journalResumed,
      legacyBackupPaths: legacyBackupPaths(batch),
      migratedFrom,
      notImportedKeys: reported(diagnostics, NOT_IMPORTED_PREFIX),
      sourcesLeftInPlace: reported(diagnostics, LEFT_IN_PLACE_PREFIX),
      sourcesBehindLink: reported(diagnostics, BEHIND_LINK_PREFIX),
      reloadRequired: batch.journalResumed || migratedFrom.length > 0,
      results: batch.results,
      skippedConflictCount: diagnostics.filter((diagnostic) => diagnostic.startsWith("skipped:")).length,
      targetBackupPaths,
      ...(batch.resumedDiagnostics === undefined ? {} : { resumedDiagnostics: batch.resumedDiagnostics }),
      ...(batch.resumedTargetBackupPath === undefined
        ? {}
        : { resumedTargetBackupPath: batch.resumedTargetBackupPath }),
      ...(batch.status === "locked" ? { error: "Configuration migration is already running" } : {}),
    }
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
      journalResumed: false,
      legacyBackupPaths: [],
      migratedFrom: [],
      notImportedKeys: [],
      sourcesLeftInPlace: [],
      sourcesBehindLink: [],
      reloadRequired: false,
      results: [],
      skippedConflictCount: 0,
      targetBackupPaths: [],
    }
  }
}
