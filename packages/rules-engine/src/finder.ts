import { existsSync, statSync } from "node:fs"
import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import {
  GLOBAL_DISTANCE,
  OPENCODE_USER_RULE_DIRS,
  PROJECT_RULE_FILES,
  PROJECT_RULE_SUBDIRS,
  USER_RULE_DIR,
} from "./constants"
import { sortCandidates } from "./ordering"
import { findProjectRoot, findRepositoryRoot } from "./project-root"
import { findRuleFilesRecursive, safeRealpathSync } from "./scanner"
import type { DirectoryScanEntry, FindRuleFilesOptions, RuleFileCandidate, RuleScanCache, RuleSource } from "./types"

export type SisyphusRuleDeprecationLogger = (message: string, meta: { event: string; path: string }) => void

const noopSisyphusRuleDeprecationLogger: SisyphusRuleDeprecationLogger = () => {}

const SISYPHUS_DEPRECATION_MESSAGE =
  "[rules] .sisyphus/rules is deprecated and will be removed in v4.3.0; migrate to .omo/rules"
const SISYPHUS_LEGACY_RULE_SOURCES: ReadonlySet<RuleSource> = new Set([".sisyphus/rules", "~/.sisyphus/rules"])
const warnedSisyphusRuleDirectories = new Set<string>()
let logSisyphusRuleDeprecation: SisyphusRuleDeprecationLogger = noopSisyphusRuleDeprecationLogger

export function setSisyphusRuleDeprecationLogger(logger: SisyphusRuleDeprecationLogger): void {
  logSisyphusRuleDeprecation = logger
}

export function findRuleFiles(
  projectRoot: string | null,
  homeDir: string,
  currentFile: string,
  options?: FindRuleFilesOptions,
  cache?: RuleScanCache,
): RuleFileCandidate[] {
  const startDir = dirname(resolve(currentFile))
  const skipClaudeUserRules = options?.skipClaudeUserRules ?? false
  const effectiveProjectRoot = resolveEffectiveProjectRoot(projectRoot, options?.workspaceDirectory, startDir)
  const cacheKey = [projectRoot ?? "", effectiveProjectRoot, startDir, skipClaudeUserRules ? "1" : "0"].join("\0")
  const cached = cache?.get(cacheKey)
  if (cached) return [...cached]
  const candidates: RuleFileCandidate[] = []
  const seenRealPaths = new Set<string>()
  const rootDistance = addProjectRuleCandidates(effectiveProjectRoot, startDir, candidates, seenRealPaths, cache)
  const innerRoot = projectRoot ?? effectiveProjectRoot
  addProjectSingleFileCandidates(innerRoot, 0, effectiveProjectRoot, candidates, seenRealPaths)
  if (innerRoot !== effectiveProjectRoot) {
    addProjectSingleFileCandidates(effectiveProjectRoot, rootDistance, effectiveProjectRoot, candidates, seenRealPaths)
  }
  addUserRuleCandidates(homeDir || userHomeDir(), skipClaudeUserRules, candidates, seenRealPaths, cache)
  const sorted = sortCandidates(candidates)
  cache?.set(cacheKey, sorted)
  return sorted
}

/**
 * A package inside a repository also follows the repository's rules, so the walk goes on to the repository's root. One
 * that is only linked into the repository belongs elsewhere and keeps to its own.
 */
function resolveEffectiveProjectRoot(
  projectRoot: string | null,
  workspaceDirectory: string | undefined,
  startDir: string,
): string {
  if (projectRoot) {
    const repositoryRoot = findRepositoryRoot(projectRoot)
    if (repositoryRoot === null) return projectRoot
    const isInside = isSameOrChildPath(safeRealpathSync(projectRoot), safeRealpathSync(repositoryRoot))
    return isInside ? repositoryRoot : projectRoot
  }
  if (!workspaceDirectory) return startDir
  const workspaceRoot = resolve(workspaceDirectory)
  return isSameOrChildPath(startDir, workspaceRoot) ? workspaceRoot : startDir
}

/** Returns how far from the start folder the walk ended. */
function addProjectRuleCandidates(
  projectRoot: string,
  startDir: string,
  candidates: RuleFileCandidate[],
  seenRealPaths: Set<string>,
  cache: RuleScanCache | undefined,
): number {
  let currentDir = startDir
  let distance = 0
  while (true) {
    // A package bounds its own folders: rules it only links to are the repository's, and are found there.
    const ruleProjectRoot =
      (isSameOrChildPath(currentDir, projectRoot) ? findProjectRoot(currentDir) : null) ?? projectRoot
    const boundaryRealPath = safeRealpathSync(ruleProjectRoot)
    for (const [parent, subdir] of PROJECT_RULE_SUBDIRS) {
      const source = `${parent}/${subdir}` as RuleSource
      const ruleDir = join(currentDir, parent, subdir)
      for (const entry of scanDirectoryWithCache(ruleDir, cache, boundaryRealPath)) {
        if (seenRealPaths.has(entry.realPath)) continue
        seenRealPaths.add(entry.realPath)
        warnSisyphusRuleDeprecation(source, entry.path)
        candidates.push({
          path: entry.path,
          realPath: entry.realPath,
          source,
          isGlobal: false,
          distance,
          relativePath: normalizePath(relative(projectRoot, entry.path)),
          projectRoot: ruleProjectRoot,
        })
      }
    }
    if (currentDir === projectRoot) break
    const parentDir = dirname(currentDir)
    if (parentDir === currentDir || !isSameOrChildPath(parentDir, projectRoot)) break
    currentDir = parentDir
    distance += 1
  }
  return distance
}

function addProjectSingleFileCandidates(
  projectRoot: string,
  distance: number,
  effectiveProjectRoot: string,
  candidates: RuleFileCandidate[],
  seenRealPaths: Set<string>,
): void {
  const projectRootRealPath = safeRealpathSync(projectRoot)
  for (const ruleFile of PROJECT_RULE_FILES) {
    const filePath = join(projectRoot, ruleFile)
    const realPath = validFileRealPath(filePath, projectRootRealPath)
    if (realPath === null || seenRealPaths.has(realPath)) continue
    seenRealPaths.add(realPath)
    candidates.push({
      path: filePath,
      realPath,
      source: ruleFile as RuleSource,
      isGlobal: false,
      distance,
      isSingleFile: true,
      relativePath: normalizePath(relative(effectiveProjectRoot, filePath)),
      projectRoot,
    })
  }
}

function addUserRuleCandidates(
  homeDir: string,
  skipClaudeUserRules: boolean,
  candidates: RuleFileCandidate[],
  seenRealPaths: Set<string>,
  cache: RuleScanCache | undefined,
): void {
  const userRuleDirs: Array<readonly [string, RuleSource]> = OPENCODE_USER_RULE_DIRS.map((dir) => [
    join(homeDir, dir),
    `~/${dir}` as RuleSource,
  ])
  if (!skipClaudeUserRules) userRuleDirs.push([join(homeDir, USER_RULE_DIR), "~/.claude/rules"])
  for (const [userRuleDir, source] of userRuleDirs) {
    for (const entry of scanDirectoryWithCache(userRuleDir, cache)) {
      if (seenRealPaths.has(entry.realPath)) continue
      seenRealPaths.add(entry.realPath)
      warnSisyphusRuleDeprecation(source, entry.path)
      candidates.push({
        path: entry.path,
        realPath: entry.realPath,
        source,
        isGlobal: true,
        distance: GLOBAL_DISTANCE,
        relativePath: normalizePath(relative(homeDir, entry.path)),
      })
    }
  }
}

function scanDirectoryWithCache(
  dir: string,
  cache: RuleScanCache | undefined,
  boundaryRealPath?: string,
): readonly DirectoryScanEntry[] {
  // What a scan keeps depends on the boundary, so a scan under one must not answer for another.
  const cacheKey = boundaryRealPath === undefined ? dir : `${boundaryRealPath}\0${dir}`
  const cached = cache?.getDirScan(cacheKey)
  if (cached) return cached
  const entries: DirectoryScanEntry[] = []
  findRuleFilesRecursive(dir, entries, new Set<string>(), boundaryRealPath)
  cache?.setDirScan(cacheKey, entries)
  return entries
}

function warnSisyphusRuleDeprecation(source: RuleSource, path: string): void {
  if (!SISYPHUS_LEGACY_RULE_SOURCES.has(source)) return
  const warningKey = dirname(path)
  if (warnedSisyphusRuleDirectories.has(warningKey)) return
  warnedSisyphusRuleDirectories.add(warningKey)
  logSisyphusRuleDeprecation(SISYPHUS_DEPRECATION_MESSAGE, {
    event: "rules-sisyphus-deprecated",
    path,
  })
}

export function _setSisyphusRuleDeprecationLoggerForTesting(logger: SisyphusRuleDeprecationLogger): void {
  logSisyphusRuleDeprecation = logger
}

export function _resetSisyphusRuleDeprecationWarningStateForTesting(): void {
  warnedSisyphusRuleDirectories.clear()
  logSisyphusRuleDeprecation = noopSisyphusRuleDeprecationLogger
}

function validFileRealPath(filePath: string, boundaryRealPath?: string): string | null {
  if (!existsSync(filePath)) return null
  try {
    if (!statSync(filePath).isFile()) return null
    const realPath = safeRealpathSync(filePath)
    if (boundaryRealPath !== undefined && !isSameOrChildPath(realPath, boundaryRealPath)) return null
    return realPath
  } catch {
    return null
  }
}

function isSameOrChildPath(childPath: string, parentPath: string): boolean {
  const relativePath = relative(parentPath, childPath)
  return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath))
}

function normalizePath(path: string): string {
  return path.replaceAll("\\", "/")
}
