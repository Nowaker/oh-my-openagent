import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { discoverOpencodeGlobalSkills } from "./loader"
import { subscribeSkillDiagnostics, type SkillDiagnostic } from "./skill-provenance"

describe("OpenCode global skill root diagnostics", () => {
  let root: string
  let configDir: string
  let customConfig: string
  let originalXdgConfig: string | undefined
  let originalCustomConfig: string | undefined
  let diagnostics: SkillDiagnostic[]
  let unsubscribe: () => void

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "known-user-skill-roots-")))
    configDir = join(root, "opencode")
    customConfig = join(root, "custom-config")
    originalXdgConfig = process.env.XDG_CONFIG_HOME
    originalCustomConfig = process.env.OPENCODE_CONFIG_DIR
    process.env.XDG_CONFIG_HOME = root
    process.env.OPENCODE_CONFIG_DIR = customConfig
    diagnostics = []
    unsubscribe = subscribeSkillDiagnostics((diagnostic) => diagnostics.push(diagnostic))
  })

  afterEach(() => {
    unsubscribe()
    if (originalXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = originalXdgConfig
    if (originalCustomConfig === undefined) delete process.env.OPENCODE_CONFIG_DIR
    else process.env.OPENCODE_CONFIG_DIR = originalCustomConfig
    rmSync(root, { recursive: true, force: true })
  })

  test("skips missing roots and roots below a non-directory without reporting a load error", async () => {
    // given
    const installed = join(configDir, "skills", "installed")
    mkdirSync(installed, { recursive: true })
    writeFileSync(join(installed, "SKILL.md"), "---\ndescription: Installed fixture skill\n---\nBody\n")
    writeFileSync(customConfig, "not a directory")

    // when
    const skills = await discoverOpencodeGlobalSkills()

    // then
    expect(skills.map((skill) => skill.name)).toEqual(["installed"])
    expect(diagnostics).toEqual([])
  })

  test("reports a symlink loop at a known root", async () => {
    // given
    mkdirSync(join(configDir, "skills"), { recursive: true })
    const loop = join(configDir, "skill")
    symlinkSync(loop, loop, "dir")
    mkdirSync(join(customConfig, "skills"), { recursive: true })
    mkdirSync(join(customConfig, "skill"))

    // when
    await discoverOpencodeGlobalSkills()

    // then
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]?.category).toBe("skill-load-error")
    expect(diagnostics[0]?.path).toBe(loop)
    expect(diagnostics[0]?.message).toContain("ELOOP")
  })
})
