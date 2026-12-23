import type { Diagnostic } from "./types.js"
import { UNCONFIRMED_DIAGNOSTICS_PREFIX } from "./unconfirmed.js"

/** typescript-language-server's command that hands a request to tsserver and returns its answer. */
export const TSSERVER_REQUEST_COMMAND = "typescript.tsserverRequest"

/** What typescript-language-server publishes for a file, each asked for by itself and answered once that check is done. */
const CHECKS = ["syntacticDiagnosticsSync", "semanticDiagnosticsSync", "suggestionDiagnosticsSync"] as const

const SEVERITIES = new Map([
  ["error", 1],
  ["warning", 2],
  ["message", 3],
  ["suggestion", 4],
])

interface TsserverDiagnostic {
  readonly start: { readonly line: number; readonly offset: number }
  readonly end: { readonly line: number; readonly offset: number }
  readonly text: string
  readonly category: string
  readonly code?: number
  readonly source?: string
}

export type TsserverRequest = (command: string, args: { readonly file: string }) => Promise<unknown>

/**
 * Checks `file` with tsserver itself. The language server only publishes, and it publishes the syntax
 * check's empty list while the type check still runs, so a published empty list does not mean a clean
 * file, and for a clean file that stays clean it publishes nothing at all.
 */
export async function tsserverDiagnostics(request: TsserverRequest, file: string): Promise<Diagnostic[]> {
  const found: Diagnostic[] = []
  for (const check of CHECKS) {
    const response = await request(check, { file })
    const body: unknown = typeof response === "object" && response !== null ? Reflect.get(response, "body") : undefined
    if (!Array.isArray(body))
      throw new Error(
        `${UNCONFIRMED_DIAGNOSTICS_PREFIX}tsserver answered ${check} for ${file} without a list of diagnostics.`,
      )
    found.push(...(body as readonly TsserverDiagnostic[]).map(toDiagnostic))
  }
  return found
}

function toDiagnostic({ start, end, text, category, code, source }: TsserverDiagnostic): Diagnostic {
  return {
    range: {
      start: { line: start.line - 1, character: start.offset - 1 },
      end: { line: end.line - 1, character: end.offset - 1 },
    },
    message: text,
    severity: SEVERITIES.get(category) ?? 1,
    source: source ?? "typescript",
    ...(code === undefined ? {} : { code }),
  }
}
