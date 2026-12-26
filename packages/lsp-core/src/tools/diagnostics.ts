import { existsSync } from "node:fs"

import { BunFileChecks, bunFileCheckTarget } from "../lsp/bun-file-checks.js"
import type { LspDiagnosticsResult } from "../lsp/client.js"
import {
  formatServerLookupError,
  isDirectoryPath,
  resolveReadablePathInsideContext,
  withLspClient,
} from "../lsp/client-wrapper.js"
import { DEFAULT_MAX_DIAGNOSTICS } from "../lsp/constants.js"
import { effectiveExtension } from "../lsp/effective-extension.js"
import { LspInvalidPathError, LspServerLookupError } from "../lsp/errors.js"
import { unclaimedExtensionLookup } from "../lsp/server-resolution.js"
import { aggregateDiagnosticsForDirectory } from "../lsp/directory-diagnostics.js"
import { filterDiagnosticsBySeverity } from "../lsp/formatters.js"
import { inferExtensionFromDirectory } from "../lsp/infer-extension.js"
import { UNCONFIRMED_DIAGNOSTICS_PREFIX } from "../lsp/unconfirmed.js"
import { missingDependencyResult } from "../missing-dependency-result.js"
import { type BunDirectoryDiagnosticsOptions, runBunDirectoryDiagnostics } from "./bun-directory-diagnostics.js"
import { type CheckedFile, diagnosticsText } from "./diagnostics-text.js"
import { clientOptions, requireString, severityFilter } from "./parameters.js"
import { text } from "./result.js"
import type { LspDiagnosticsDetails, ToolExecutionResult } from "./types.js"

/** One for the process: the runs of all its callers wait for each other. */
let sharedFileChecks: BunFileChecks | undefined

export interface BunDiagnosticsOptions extends BunDirectoryDiagnosticsOptions {
  readonly fileChecks?: BunFileChecks
}

export async function executeLspDiagnostics(
  params: Record<string, unknown>,
  signal?: AbortSignal,
  bunOptions: BunDiagnosticsOptions = {},
): Promise<ToolExecutionResult> {
  const filePath = requireString(params, "filePath")
  const severity = severityFilter(params)

  try {
    const absPath = resolveReadablePathInsideContext(filePath)
    if (isDirectoryPath(absPath)) {
      const extension = inferExtensionFromDirectory(absPath)
      if (!extension) {
        const message = `No supported source files found in directory: ${absPath}`
        const details: LspDiagnosticsDetails = {
          filePath,
          severity,
          mode: "directory",
          diagnostics: [],
          totalDiagnostics: 0,
          truncated: false,
          error: message,
          errorKind: "no_files",
        }
        return text(message, details)
      }

      const bun = await runBunDirectoryDiagnostics(absPath, extension, severity, signal, bunOptions)
      if (bun !== undefined) {
        const details: LspDiagnosticsDetails = {
          filePath,
          severity,
          mode: "directory",
          diagnostics: [...bun.diagnostics],
          totalDiagnostics: bun.diagnostics.length,
          truncated: bun.diagnostics.length > DEFAULT_MAX_DIAGNOSTICS,
          projectCommands: [...bun.projectCommands],
        }
        return text(bun.output, details)
      }

      const output = await aggregateDiagnosticsForDirectory(
        absPath,
        extension,
        severity,
        undefined,
        signal === undefined ? {} : { signal },
      )
      const details: LspDiagnosticsDetails = {
        filePath,
        severity,
        mode: "directory",
        diagnostics: [],
        totalDiagnostics: output.totalDiagnostics,
        truncated: false,
        fileFailures: [...output.fileFailures],
        ...(output.notChecked === undefined ? {} : { notChecked: [...output.notChecked] }),
        ...(output.unconfirmed ? { unconfirmed: true } : {}),
      }
      return text(output.output, details)
    }

    const target = await bunFileCheckTarget(absPath, bunOptions)
    if (target !== undefined) {
      const checks = bunOptions.fileChecks ?? (sharedFileChecks ??= new BunFileChecks())
      // A missing file would keep the others in its run from being confirmed.
      const result = existsSync(absPath)
        ? await checks.check(target, signal)
        : { items: [], notChecked: `there is no file ${absPath}.` }
      const answer = fileAnswer(result, { serverId: "bun check", filePath, absPath, severity })
      return text(answer.text, { ...answer.details, projectCommands: ["bun check"] })
    }

    const { result, serverId } = await withLspClient(
      filePath,
      async (client, _workspaceRoot, resolvedFilePath) => ({
        result: await client.diagnostics(resolvedFilePath, signal),
        serverId: client.serverId(),
      }),
      "diagnostics",
      clientOptions(signal),
    )
    if (result.transientError) {
      const message = result.transientError.message
      const details: LspDiagnosticsDetails = {
        filePath,
        severity,
        mode: "file",
        diagnostics: [],
        totalDiagnostics: 0,
        truncated: false,
        error: message,
        errorKind: result.transientError.kind,
      }
      return text(message, details, true)
    }

    const answer = fileAnswer(result, { serverId, filePath, absPath, severity })
    return text(answer.text, answer.details)
  } catch (error) {
    const missingDependency = missingDependencyResult(error, fileFailureDetails(filePath, severity))
    if (missingDependency) return missingDependency
    // A check that failed says nothing about the code, so the post-edit check must not take it for a defect.
    if (!(error instanceof Error) || error instanceof LspInvalidPathError || signal?.aborted) throw error
    if (error.message.startsWith(UNCONFIRMED_DIAGNOSTICS_PREFIX)) throw error
    throw new Error(`${UNCONFIRMED_DIAGNOSTICS_PREFIX}${error.message}`, { cause: error })
  }
}

function fileAnswer(
  result: LspDiagnosticsResult,
  { serverId, filePath, absPath, severity }: CheckedFile & { readonly absPath: string },
): { readonly text: string; readonly details: LspDiagnosticsDetails } {
  const diagnostics = filterDiagnosticsBySeverity(result.items, severity)
  const answer = diagnosticsText(result, { serverId, filePath: absPath, severity })
  return {
    text: answer,
    details: {
      filePath,
      severity,
      mode: "file",
      diagnostics: diagnostics.map((diagnostic) => ({ file: absPath, diagnostic })),
      totalDiagnostics: diagnostics.length,
      truncated: diagnostics.length > DEFAULT_MAX_DIAGNOSTICS,
      ...(answer.startsWith(UNCONFIRMED_DIAGNOSTICS_PREFIX) ? { unconfirmed: true } : {}),
    },
  }
}

/**
 * The answer {@link executeLspDiagnostics} gives a file whose extension no server claims, decided from config
 * alone; undefined for any other input. A caller that only proxies the tool can return it without starting the
 * process that would serve the request.
 */
export function unclaimedFileDiagnostics(params: Record<string, unknown>): ToolExecutionResult | undefined {
  const filePath = params["filePath"]
  if (typeof filePath !== "string" || filePath.length === 0) return undefined
  const absPath = resolveReadablePathInsideContext(filePath)
  if (isDirectoryPath(absPath)) return undefined
  const lookup = unclaimedExtensionLookup(effectiveExtension(absPath))
  if (lookup === undefined) return undefined
  const error = new LspServerLookupError(formatServerLookupError(lookup), lookup)
  return missingDependencyResult(error, fileFailureDetails(filePath, severityFilter(params))) ?? undefined
}

function fileFailureDetails(
  filePath: string,
  severity: LspDiagnosticsDetails["severity"],
): Omit<LspDiagnosticsDetails, "error" | "errorKind"> {
  return { filePath, severity, mode: "file", diagnostics: [], totalDiagnostics: 0, truncated: false }
}
