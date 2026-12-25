import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { npmCiReason } from "./npm-ci-if-needed.mjs"

const MAC = { platform: "darwin", arch: "arm64", libc: undefined, env: {} } as const

const LOCKED = {
  "node_modules/tool": { version: "1.0.0", integrity: "sha512-tool" },
  "node_modules/tool-darwin-arm64": {
    version: "1.0.0",
    integrity: "sha512-mac",
    optional: true,
    os: ["darwin"],
    cpu: ["arm64"],
  },
  "node_modules/tool-linux-x64-gnu": {
    version: "1.0.0",
    integrity: "sha512-gnu",
    optional: true,
    os: ["linux"],
    cpu: ["x64"],
    libc: ["glibc"],
  },
  "node_modules/tool-linux-x64-musl": {
    version: "1.0.0",
    integrity: "sha512-musl",
    optional: true,
    os: ["linux"],
    cpu: ["x64"],
    libc: ["musl"],
  },
} as const

type LockKey = keyof typeof LOCKED

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value))
}

/** A package with one workspace, and a node_modules npm finished with exactly `installed`. */
function installedPackage(
  installed: readonly LockKey[] = ["node_modules/tool", "node_modules/tool-darwin-arm64"],
): string {
  const root = mkdtempSync(join(tmpdir(), "npm-ci-if-needed-"))
  roots.push(root)
  const member = { name: "member", version: "1.0.0", dependencies: { tool: "1.0.0" } }
  const manifest = { name: "pkg", version: "1.0.0", workspaces: ["member"], devDependencies: { tool: "1.0.0" } }
  const local = { "node_modules/member": { resolved: "member", link: true }, member }
  writeJson(join(root, "package.json"), manifest)
  writeJson(join(root, "member", "package.json"), member)
  writeJson(join(root, "package-lock.json"), { lockfileVersion: 3, packages: { "": manifest, ...local, ...LOCKED } })
  writeJson(join(root, "node_modules", ".package-lock.json"), {
    lockfileVersion: 3,
    packages: { ...local, ...Object.fromEntries(installed.map((key) => [key, LOCKED[key]])) },
  })
  writeJson(join(root, "node_modules", "member", "package.json"), member)
  for (const key of installed) writeJson(join(root, key, "package.json"), { name: key })
  return root
}

function relock(root: string, change: (packages: Record<string, unknown>) => Record<string, unknown>): void {
  const path = join(root, "package-lock.json")
  const lock: { packages: Record<string, unknown> } = JSON.parse(readFileSync(path, "utf8"))
  writeJson(path, { ...lock, packages: change(lock.packages) })
}

describe("npmCiReason", () => {
  test("a finished install of the lockfile for this platform needs no npm ci", () => {
    expect(npmCiReason(installedPackage(), MAC)).toBeUndefined()
  })

  test("CI and a release build always run npm ci", () => {
    const root = installedPackage()
    expect(npmCiReason(root, { ...MAC, env: { CI: "true" } })).toBe("CI")
    expect(npmCiReason(root, { ...MAC, env: { OMO_NPM_CI: "always" } })).toBe("OMO_NPM_CI=always")
  })

  test("a missing, unreadable or unfinished node_modules needs npm ci", () => {
    const missing = installedPackage()
    rmSync(join(missing, "node_modules"), { recursive: true })
    expect(npmCiReason(missing, MAC)).toContain("cannot be read")

    const broken = installedPackage()
    writeFileSync(join(broken, "node_modules", ".package-lock.json"), "{")
    expect(npmCiReason(broken, MAC)).toContain("cannot be read")

    const unfinished = installedPackage()
    rmSync(join(unfinished, "node_modules", "tool"), { recursive: true })
    expect(npmCiReason(unfinished, MAC)).toBe("node_modules/tool is missing on disk")
  })

  test("a package that differs from the lockfile needs npm ci", () => {
    const root = installedPackage()
    relock(root, (packages) => ({ ...packages, "node_modules/tool": { version: "1.0.1", integrity: "sha512-new" } }))
    expect(npmCiReason(root, MAC)).toBe("node_modules/tool differs from package-lock.json")
  })

  test("an installed package the lockfile no longer names needs npm ci", () => {
    const root = installedPackage()
    relock(root, ({ "node_modules/tool": _dropped, ...rest }) => rest)
    expect(npmCiReason(root, MAC)).toBe("node_modules/tool is not in package-lock.json")
  })

  test("a manifest changed without its lockfile still reaches npm ci, which refuses it", () => {
    const root = installedPackage()
    writeJson(join(root, "package.json"), {
      name: "pkg",
      version: "1.0.0",
      workspaces: ["member"],
      devDependencies: { tool: "2.0.0" },
    })
    expect(npmCiReason(root, MAC)).toBe("package.json differs from package-lock.json")

    const member = installedPackage()
    writeJson(join(member, "member", "package.json"), {
      name: "member",
      version: "1.0.0",
      dependencies: { tool: "2.0.0" },
    })
    expect(npmCiReason(member, MAC)).toBe("member/package.json differs from package-lock.json")
  })

  test("a package that builds on install needs npm ci", () => {
    const root = installedPackage()
    const path = join(root, "member", "package.json")
    writeJson(path, { ...JSON.parse(readFileSync(path, "utf8")), scripts: { prepare: "build" } })
    expect(npmCiReason(root, MAC)).toBe("member/package.json has install scripts")
  })

  test("a node_modules installed on another platform needs npm ci", () => {
    const root = installedPackage()
    expect(npmCiReason(root, { ...MAC, arch: "x64" })).toBe("node_modules/tool-darwin-arm64 is for another platform")
    expect(npmCiReason(root, { platform: "linux", arch: "x64", libc: "glibc", env: {} })).toBe(
      "node_modules/tool-darwin-arm64 is for another platform",
    )
  })

  test("an optional package missing for this platform needs npm ci", () => {
    expect(npmCiReason(installedPackage(["node_modules/tool"]), MAC)).toBe(
      "node_modules/tool-darwin-arm64 is not installed",
    )
  })

  test("glibc and musl are different platforms", () => {
    const root = installedPackage(["node_modules/tool", "node_modules/tool-linux-x64-gnu"])
    const linux = { platform: "linux", arch: "x64", env: {} } as const
    expect(npmCiReason(root, { ...linux, libc: "glibc" })).toBeUndefined()
    expect(npmCiReason(root, { ...linux, libc: "musl" })).toBe(
      "node_modules/tool-linux-x64-gnu is for another platform",
    )
  })
})
