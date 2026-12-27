import { describe, expect, test } from "bun:test"
import { runMigration, runMigrations, type MigrationBoundary } from "../index"
import { MemoryMigrationFileSystem, migrationFixture, parseFile } from "./migration-test-support"

const crashBoundaries: readonly MigrationBoundary[] = [
  "journal-written",
  "target-written",
  "target-recorded",
  "source-moved",
  "source-recorded",
]

describe("runMigration recovery", () => {
  for (const boundary of crashBoundaries) {
    test(`#given a crash after ${boundary} #when the next entrypoint runs #then it resumes before predicate evaluation`, () => {
      // given
      const fileSystem = new MemoryMigrationFileSystem()
      let recoveryTransformCalls = 0
      fileSystem.files.set(migrationFixture.sourcePath, `{}`)

      // when
      const crash = (): void => {
        runMigration({
          env: migrationFixture.env,
          fileSystem,
          id: "crash-safe",
          onBoundary: (current) => {
            if (current === boundary) throw new Error(`Injected crash after ${boundary}`)
          },
          pid: 100,
          sources: [{ path: migrationFixture.sourcePath }],
          targetPath: migrationFixture.targetPath,
          transform: () => ({ task: { default_concurrency: 3 } }),
        })
      }
      expect(crash).toThrow(`Injected crash after ${boundary}`)
      const recovered = runMigration({
        env: migrationFixture.env,
        fileSystem,
        id: "crash-safe",
        pid: 100,
        sources: [{ path: migrationFixture.sourcePath }],
        targetPath: migrationFixture.targetPath,
        transform: () => {
          recoveryTransformCalls += 1
          return { task: { default_concurrency: 3 } }
        },
      })

      // then
      expect(recovered.status).toBe("skipped")
      expect(recovered.journalResumed).toBe(true)
      expect(recoveryTransformCalls).toBe(0)
      expect(parseFile(fileSystem, migrationFixture.targetPath)._migrations).toEqual(["crash-safe"])
      expect(fileSystem.existsSync(migrationFixture.sourcePath)).toBe(false)
      expect(fileSystem.existsSync(`${migrationFixture.sourcePath}.bak.crash-safe`)).toBe(true)
      expect(fileSystem.existsSync("/home/alice/.omo/.migration-journal.json")).toBe(false)
    })
  }

  test("#given a copy across file systems that is cut off halfway #when the next entrypoint runs #then the backup is whole and the source is gone", () => {
    // given
    const content = JSON.stringify({ task: { default_concurrency: 3 } })
    const fileSystem = new (class extends MemoryMigrationFileSystem {
      cutOff = true
      override renameSync(oldPath: string, newPath: string): void {
        if (oldPath === migrationFixture.sourcePath)
          throw Object.assign(new Error("cross-device link"), { code: "EXDEV" })
        super.renameSync(oldPath, newPath)
      }
      override copyFileSync(source: string, destination: string): void {
        if (!this.cutOff) return super.copyFileSync(source, destination)
        this.cutOff = false
        this.files.set(destination, this.readFileSync(source, "utf-8").slice(0, 5))
        throw new Error("no space left")
      }
    })()
    fileSystem.files.set(migrationFixture.sourcePath, content)
    const migrate = () =>
      runMigration({
        env: migrationFixture.env,
        fileSystem,
        id: "cut-off",
        pid: 100,
        sources: [{ path: migrationFixture.sourcePath }],
        targetPath: migrationFixture.targetPath,
        transform: () => ({ task: { default_concurrency: 3 } }),
      })
    expect(migrate).toThrow("no space left")

    // when
    const recovered = migrate()

    // then
    expect(recovered.journalResumed).toBe(true)
    expect(fileSystem.files.get(`${migrationFixture.sourcePath}.bak.cut-off`)).toBe(content)
    expect(fileSystem.existsSync(migrationFixture.sourcePath)).toBe(false)
    expect([...fileSystem.files.keys()].filter((path) => path.endsWith(".partial"))).toEqual([])
  })

  test("#given a journal of an older version with values in its messages #when it is resumed #then only the setting is named", () => {
    // given
    const fileSystem = new MemoryMigrationFileSystem()
    fileSystem.files.set(
      "/home/alice/.omo/.migration-journal.json",
      JSON.stringify({
        backupMoves: [],
        completedMoves: [],
        diagnostics: ['skipped: [opencode].agents.oracle.prompt legacy="SECRET\nlegacy=x" kept="ALSO SECRET"'],
        migrationId: "older",
        targetPath: migrationFixture.targetPath,
        targetWrite: { additions: {} },
        targetWritten: false,
        version: 1,
      }),
    )

    // when
    const batch = runMigrations({ discover: () => [], env: migrationFixture.env, fileSystem })

    // then
    expect(batch.resumedDiagnostics).toEqual(["skipped: [opencode].agents.oracle.prompt (the current value stays)"])
  })
})
