import type { MigrationBackupMove } from "./journal"
import { MigrationTransactionError, type MigrationFileSystem } from "./types"

function isCrossDeviceError(error: unknown): boolean {
  return error instanceof Error && Reflect.get(error, "code") === "EXDEV"
}

export function moveMigrationBackup(fileSystem: MigrationFileSystem, move: MigrationBackupMove): void {
  if (fileSystem.existsSync(move.to))
    throw new MigrationTransactionError(`Migration backup path already exists: ${move.to}`)
  if (!move.viaLink) {
    try {
      fileSystem.renameSync(move.from, move.to)
      return
    } catch (error) {
      if (!isCrossDeviceError(error)) throw error
    }
  }
  // Under its final name only once it is whole: a copy cut off halfway is made anew by the next start.
  const partial = `${move.to}.partial`
  if (fileSystem.existsSync(partial)) fileSystem.unlinkSync(partial)
  fileSystem.copyFileSync(move.from, partial)
  fileSystem.renameSync(partial, move.to)
  fileSystem.unlinkSync(move.from)
}
