import { afterEach, describe, expect, test } from "bun:test"
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { parse } from "jsonc-parser"
import type { MigrationBoundary } from "../../omo-config-core/src/migration"
import { runOpenCodeStartupMigration } from "./startup-migration"

const FILE = "oh-my-openagent.jsonc"
const CONTENT = '// kept in a dotfiles checkout\n{ "disabled_hooks": ["comment-checker"] }\n'
const fixtures: string[] = []

/** A home whose OpenCode config lives in a checkout, reached through a link to the file or to its folder. */
function linkedHome(link: "directory" | "file") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omo-linked-config-")))
  fixtures.push(root)
  const homeDir = join(root, "home")
  const checkout = join(root, "dotfiles", "opencode")
  const configDir = join(homeDir, ".config", "opencode")
  mkdirSync(checkout, { recursive: true })
  mkdirSync(link === "file" ? configDir : dirname(configDir), { recursive: true })
  writeFileSync(join(checkout, FILE), CONTENT)
  if (link === "file") symlinkSync(join(checkout, FILE), join(configDir, FILE))
  else symlinkSync(checkout, configDir)
  const run = (onBoundary?: (boundary: MigrationBoundary) => void) =>
    runOpenCodeStartupMigration({
      cwd: homeDir,
      env: { HOME: homeDir },
      environment: { HOME: homeDir, XDG_CONFIG_HOME: join(homeDir, ".config") },
      homeDir,
      ...(onBoundary === undefined ? {} : { onBoundary }),
    })
  const settings = () => parse(readFileSync(join(homeDir, ".omo", "omo.jsonc"), "utf-8"))["[opencode]"]
  return { behind: join(checkout, FILE), found: join(configDir, FILE), homeDir, run, settings }
}

afterEach(() => {
  for (const root of fixtures.splice(0)) rmSync(root, { force: true, recursive: true })
})

describe("legacy configuration behind a link", () => {
  test("#given the file is a link #when it is migrated #then the backup is a copy, the link is gone, and the file behind it is untouched", () => {
    const home = linkedHome("file")

    const result = home.run()

    expect(result.error).toBeUndefined()
    expect(home.settings()).toEqual({ disabled_hooks: ["comment-checker"] })
    expect(readFileSync(home.behind, "utf-8")).toBe(CONTENT)
    expect(() => lstatSync(home.found)).toThrow("ENOENT")
    expect(result.migratedFrom).toEqual([home.found])
    const [backup] = result.legacyBackupPaths
    expect(lstatSync(backup).isSymbolicLink()).toBe(false)
    expect(readFileSync(backup, "utf-8")).toBe(CONTENT)
  })

  test("#given a crash after the copy of a linked file #when the next start goes on #then the link is removed and the file behind it is untouched", () => {
    const home = linkedHome("file")
    const crashed = home.run((boundary) => {
      if (boundary === "target-recorded") throw new Error("crash")
    })
    expect(crashed.error).toBe("crash")
    const journal = JSON.parse(readFileSync(join(home.homeDir, ".omo", ".migration-journal.json"), "utf-8"))
    copyFileSync(home.found, journal.backupMoves[0].to)

    const resumed = home.run()

    expect(resumed.error).toBeUndefined()
    expect(resumed.journalResumed).toBe(true)
    expect(() => lstatSync(home.found)).toThrow("ENOENT")
    expect(readFileSync(home.behind, "utf-8")).toBe(CONTENT)
  })

  test("#given its folder is a link #when it is migrated #then its settings are imported and the file stays, named", () => {
    const home = linkedHome("directory")

    const result = home.run()

    expect(result.error).toBeUndefined()
    expect(home.settings()).toEqual({ disabled_hooks: ["comment-checker"] })
    expect(readFileSync(home.behind, "utf-8")).toBe(CONTENT)
    expect(result.migratedFrom).toEqual([home.behind])
    expect(result.sourcesBehindLink).toEqual([home.behind])
    expect(result.sourcesLeftInPlace).toEqual([])
    expect(home.run().sourcesBehindLink).toEqual([home.behind])
    expect(result.legacyBackupPaths).toEqual([])
    expect(existsSync(join(home.homeDir, ".omo", ".migration-journal.json"))).toBe(false)
  })
})
