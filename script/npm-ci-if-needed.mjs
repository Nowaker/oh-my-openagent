// `npm ci` deletes node_modules and writes every file again, so each local build of a nested npm
// package threw away a tree that already matched its lockfile, along with the disk blocks a git
// worktree shared with the main checkout through a copy-on-write clone of it. This runs `npm ci`
// only when node_modules is not a finished install of package-lock.json for this platform.
//
// npm writes node_modules/.package-lock.json at the end of an install. It names what was installed,
// so it lacks the optional packages of other platforms and is otherwise equal to package-lock.json.
//
// CI and release builds always run `npm ci`: CI sets `CI`, `prepublishOnly` sets `OMO_NPM_CI=always`.
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual } from "node:util"
import { npmSpawnOptions } from "./npm-invocation.mjs"

const MANIFEST_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "peerDependenciesMeta",
  "workspaces",
]

// npm ci also runs these in the package, its workspaces and its file: dependencies.
const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare"]

function currentHost() {
  const glibc = process.platform === "linux" ? process.report.getReport().header.glibcVersionRuntime : undefined
  return {
    platform: process.platform,
    arch: process.arch,
    libc: process.platform !== "linux" ? undefined : glibc ? "glibc" : "musl",
    env: process.env,
  }
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"))
}

/** npm's `os`, `cpu` and `libc` lists: names to accept, or `!name` to refuse. */
function accepts(list, value) {
  if (list === undefined) return true
  if (value === undefined || list.includes(`!${value}`)) return false
  return list.includes(value) || list.includes("any") || list.every((name) => name.startsWith("!"))
}

function fits(entry, host) {
  return accepts(entry.os, host.platform) && accepts(entry.cpu, host.arch) && accepts(entry.libc, host.libc)
}

function sameManifest(manifest, locked) {
  return MANIFEST_FIELDS.every((field) => isDeepStrictEqual(manifest[field] ?? {}, locked[field] ?? {}))
}

/** Why `directory` needs `npm ci`, or undefined when its node_modules already is that install. */
export function npmCiReason(directory, host = currentHost()) {
  if (host.env.CI && host.env.CI !== "false") return "CI"
  if (host.env.OMO_NPM_CI === "always") return "OMO_NPM_CI=always"
  let locked
  let installed
  try {
    locked = readJson(join(directory, "package-lock.json")).packages
    installed = readJson(join(directory, "node_modules", ".package-lock.json")).packages
  } catch (error) {
    return `a lockfile cannot be read (${error.code ?? error.message})`
  }
  if (!locked || !installed) return "a lockfile names no packages"
  for (const [path, entry] of Object.entries(installed)) {
    if (!(path in locked)) return `${path} is not in package-lock.json`
    if (!isDeepStrictEqual(entry, locked[path])) return `${path} differs from package-lock.json`
    if (!fits(entry, host)) return `${path} is for another platform`
    if (!existsSync(join(directory, path, "package.json"))) return `${path} is missing on disk`
  }
  for (const [path, entry] of Object.entries(locked)) {
    if (path !== "" && !(path in installed) && !(entry.optional && !fits(entry, host)))
      return `${path} is not installed`
    // The package itself, its workspaces and its `file:` dependencies: `npm ci` refuses a manifest its lockfile does not match.
    if (path.includes("node_modules/") || entry.link) continue
    const file = join(directory, path, "package.json")
    const manifest = existsSync(file) ? readJson(file) : undefined
    if (!manifest || !sameManifest(manifest, entry))
      return `${join(path, "package.json")} differs from package-lock.json`
    if (INSTALL_SCRIPTS.some((name) => manifest.scripts?.[name]))
      return `${join(path, "package.json")} has install scripts`
  }
  return undefined
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const directory = process.argv[2]
  if (directory === undefined) {
    console.error("error: missing required argument: <package directory>")
    process.exit(2)
  }
  const reason = npmCiReason(directory)
  if (reason === undefined) {
    console.log(`${directory}: node_modules already matches package-lock.json, npm ci skipped`)
  } else {
    console.log(`${directory}: npm ci (${reason})`)
    const result = spawnSync("npm", ["ci"], { cwd: directory, stdio: "inherit", ...npmSpawnOptions() })
    if (result.error) throw result.error
    process.exit(result.status ?? 1)
  }
}
