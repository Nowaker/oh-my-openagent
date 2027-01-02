import { existsSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { PROJECT_MARKERS, REPOSITORY_MARKERS } from "./constants"

type RootCache = Map<string, string | null>

const projectRootCache: RootCache = new Map()
const repositoryRootCache: RootCache = new Map()

export function clearProjectRootCache(): void {
  projectRootCache.clear()
  repositoryRootCache.clear()
}

export function findProjectRoot(startPath: string): string | null {
  return findMarkedAncestor(startPath, PROJECT_MARKERS, projectRootCache)
}

/** The Git checkout a path is in, over any packages in between. A worktree, submodule or nested repository is one of its own. */
export function findRepositoryRoot(startPath: string): string | null {
  return findMarkedAncestor(startPath, REPOSITORY_MARKERS, repositoryRootCache)
}

function findMarkedAncestor(startPath: string, markers: readonly string[], cache: RootCache): string | null {
  const cached = cache.get(startPath)
  if (cached !== undefined) return cached
  const startDir = resolveStartDir(startPath)
  const cachedStartDir = cache.get(startDir)
  if (cachedStartDir !== undefined) {
    cache.set(startPath, cachedStartDir)
    return cachedStartDir
  }

  const visited: string[] = []
  let current = startDir
  let resolved: string | null = null
  while (true) {
    const cachedAncestor = cache.get(current)
    if (cachedAncestor !== undefined) {
      resolved = cachedAncestor
      break
    }
    visited.push(current)
    if (markers.some((marker) => existsSync(join(current, marker)))) {
      resolved = current
      break
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }

  for (const directory of visited) cache.set(directory, resolved)
  cache.set(startPath, resolved)
  return resolved
}

function resolveStartDir(startPath: string): string {
  try {
    return statSync(startPath).isDirectory() ? startPath : dirname(startPath)
  } catch {
    return dirname(startPath)
  }
}
