import { homedir } from "node:os"
import { resolve } from "node:path"
import { resolveLinkedWorktreeSource } from "@oh-my-opencode/memory-core/git-layout"
import type { LookAtConfig } from "../../config/schema/look-at"
import { containsPath } from "../../shared/contains-path"

const expandHome = (path: string): string => path.replace(/^~(?=\/|$)/, homedir())

/**
 * Who looks by default in the session's directory: the row of the innermost folder that holds it, or else the setting
 * for everywhere. A Git worktree counts as its main checkout, wherever it lies.
 */
export function defaultModelsIn(config: LookAtConfig | undefined, directory: string): NonNullable<LookAtConfig["default_models"]> {
  const project = resolveLinkedWorktreeSource(directory)?.hashSource ?? directory
  const rows = (config?.project_defaults ?? [])
    .map((row) => ({ ...row, path: resolve(expandHome(row.path)) }))
    .filter(({ path }) => containsPath(path, project))
  const innermost = rows.find((row) => rows.every(({ path }) => containsPath(path, row.path)))
  return innermost?.default_models ?? config?.default_models ?? "configured"
}
