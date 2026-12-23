import type { LspDiagnosticsResult } from "../lsp/client.js"
import { DEFAULT_MAX_DIAGNOSTICS } from "../lsp/constants.js"
import { effectiveExtension } from "../lsp/effective-extension.js"
import { filterDiagnosticsBySeverity, formatDiagnostic } from "../lsp/formatters.js"
import type { SeverityFilter } from "../lsp/types.js"
import { onlyLints, typesNotChecked, UNCONFIRMED_DIAGNOSTICS_PREFIX, unansweredText } from "../lsp/unconfirmed.js"

export interface CheckedFile {
  readonly serverId: string
  readonly filePath: string
  readonly severity: SeverityFilter
}

/** The answer for one checked file. "No diagnostics found" is only for a file its server checked and found clean. */
export function diagnosticsText(result: LspDiagnosticsResult, { serverId, filePath, severity }: CheckedFile): string {
  if (result.unanswered) return unansweredText(serverId, filePath)
  const diagnostics = filterDiagnosticsBySeverity(result.items, severity)
  const linted = onlyLints(serverId, effectiveExtension(filePath)) ? typesNotChecked(serverId) : undefined
  if (diagnostics.length === 0) {
    return linted === undefined ? "No diagnostics found" : `${UNCONFIRMED_DIAGNOSTICS_PREFIX}${linted}`
  }
  const total = diagnostics.length
  return [
    ...(total > DEFAULT_MAX_DIAGNOSTICS
      ? [`Found ${total} diagnostics (showing first ${DEFAULT_MAX_DIAGNOSTICS}):`]
      : []),
    ...diagnostics.slice(0, DEFAULT_MAX_DIAGNOSTICS).map(formatDiagnostic),
    ...(linted === undefined ? [] : [linted]),
  ].join("\n")
}
