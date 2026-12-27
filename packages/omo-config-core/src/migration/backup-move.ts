import type { MigrationBackupMove } from "./journal"
import type { MigrationFileSystem } from "./types"

function isCrossDeviceError(error: unknown): boolean {
  return error instanceof Error && Reflect.get(error, "code") === "EXDEV"
}

export function moveMigrationBackup(fileSystem: MigrationFileSystem, move: MigrationBackupMove): void {
  if (!move.viaLink) {
    try {
      fileSystem.renameSync(move.from, move.to)
      return
    } catch (error) {
      if (!isCrossDeviceError(error)) throw error
    }
  }
  fileSystem.copyFileSync(move.from, move.to)
  fileSystem.unlinkSync(move.from)
}
