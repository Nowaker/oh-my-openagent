import { canonicalizeExistingOrNearestAncestor } from "../request-context.js"
import { type BunCheckReport, parseBunCheckReport } from "./bun-command-output.js"
import type { BunCommandRun } from "./bun-project-checks.js"
import type { LspDiagnosticsResult } from "./client.js"
import { formatDiagnostic } from "./formatters.js"

const CLEAN = /^✓ No type errors in ([\d,]+) files?(?: across [\d,]+ projects)? \[[^\]]+\]$/
const ERRORS =
  /^Found ([\d,]+) errors?(?: in [\d,]+ files?)?, checked ([\d,]+) files?(?: across [\d,]+ projects)? \[[^\]]+\]$/
const STOPPED = /^note: Stopped before type checking /
const ERRORS_PER_FILE = /^ +[\d,]+ {2}\S.*:\d+$/
/** Advice about packages that are not installed; its errors are listed like any others. */
const ADVICE = /^note: (?:Bun's type definitions |[\d,]+ (?:dependency|dependencies|more package\.json) )/

/** One run of `bun check --no-pretty`, read strictly: a line or a number that does not fit is a `problem`. */
export interface BunCheckRun extends BunCheckReport {
  readonly checkedFiles: number
  /** It checked no types, because a file it read has a syntax error or the project's configuration a serious one. */
  readonly stopped: boolean
  readonly problem?: string
}

export function readBunCheckRun(run: BunCommandRun, cwd: string): BunCheckRun {
  const report = parseBunCheckReport(run.stdout, cwd)
  const unknown = [...report.unknownLines]
  const summaries: { readonly errors: number; readonly checked: number }[] = []
  let stopped = false
  const count = (digits: string | undefined) => Number((digits ?? "").replaceAll(",", ""))
  for (const line of run.stderr.split(/\r?\n/)) {
    const clean = CLEAN.exec(line)
    const errors = ERRORS.exec(line)
    if (clean) summaries.push({ errors: 0, checked: count(clean[1]) })
    else if (errors) summaries.push({ errors: count(errors[1]), checked: count(errors[2]) })
    else if (STOPPED.test(line)) stopped = true
    else if (line !== "" && !ERRORS_PER_FILE.test(line) && !ADVICE.test(line)) unknown.push(line)
  }
  const summary = summaries[0]
  const errorCount = report.projectErrors.length + report.diagnostics.length
  const fits = summaries.length === 1 && summary?.errors === errorCount && run.exitCode === (errorCount === 0 ? 0 : 1)
  const problem =
    unknown[0] ??
    (fits ? undefined : `exit ${run.exitCode ?? "by signal"}, ${errorCount} errors listed, ${run.stderr.trim()}`)
  return {
    ...report,
    checkedFiles: summary?.checked ?? 0,
    stopped,
    ...(problem === undefined ? {} : { problem }),
  }
}

/**
 * What a run says about one of its files. "No items" without `notChecked` is not proof yet: the run
 * counts the files it checked, imports included, and does not name them. `provesEach` is that proof.
 */
export function resultForFile(run: BunCheckRun, filePath: string): LspDiagnosticsResult {
  const canonicalPath = canonicalizeExistingOrNearestAncestor(filePath)
  const own = ({ file }: { readonly file: string }) => canonicalizeExistingOrNearestAncestor(file) === canonicalPath
  const items = run.diagnostics.filter(own).map(({ diagnostic }) => diagnostic)
  if (items.length > 0 && run.stopped) {
    return { items, notChecked: "Its types are checked once the errors that stopped bun check are fixed." }
  }
  const blocking = [
    ...run.projectErrors,
    ...run.diagnostics
      .filter(({ file }) => run.stopped || file.endsWith(".json"))
      .map(({ file, diagnostic }) => `${file}: ${formatDiagnostic(diagnostic)}`),
  ]
  if (items.length === 0 && blocking.length > 0) {
    return { items, notChecked: `bun check could not check it because of ${blocking[0]}` }
  }
  if (run.problem !== undefined)
    return { items, notChecked: `bun check gave an answer that is not known: ${run.problem}` }
  if (run.stopped) return { items, notChecked: "bun check stopped before it checked any types." }
  return { items }
}

/** Whether a run over `files`, each named once and with `--noResolve`, checked every one: without imports its count is theirs alone. */
export function provesEach(run: BunCheckRun, files: readonly string[]): boolean {
  return run.problem === undefined && !run.stopped && run.checkedFiles === files.length
}
