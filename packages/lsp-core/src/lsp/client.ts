import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { LspClientConnection } from "./connection.js"
import type { LspClientTimeoutOptions } from "./transport.js"
import type {
  Diagnostic,
  DocumentSymbol,
  FormattingOptions,
  Location,
  LocationLink,
  PrepareRenameDefaultBehavior,
  PrepareRenameResult,
  Range,
  ResolvedServer,
  SymbolInfo,
  TextEdit,
  WorkspaceEdit,
} from "./types.js"
import { LspRequestTimeoutError } from "./errors.js"
import { WorkspaceDocumentState } from "./workspace-document-state.js"
import type { TimerProvider } from "./timer-provider.js"
import type { LspRenameResult, WorkspaceEditCommitIo } from "./workspace-edit-types.js"
import { TSSERVER_REQUEST_COMMAND, tsserverDiagnostics } from "./tsserver-diagnostics.js"
import { UNCONFIRMED_DIAGNOSTICS_PREFIX } from "./unconfirmed.js"
import { WorkspaceMutationController } from "./workspace-mutation-controller.js"

const DIAGNOSTICS_FRESHNESS_TIMEOUT_MS = 3_000
const VERSIONLESS_PUBLISH_QUIESCENCE_MS = 250
/** Below the daemon's 30 s request limit, so the caller gets this answer and not that timeout. */
const PROJECT_LOADING_TIMEOUT_MS = 20_000

export interface LspDiagnosticsResult {
  readonly items: Diagnostic[]
  readonly transientError?: {
    readonly kind: "freshness_timeout" | "project_loading"
    readonly message: string
  }
  /**
   * The server only pushes diagnostics and pushed none for this file. Some servers (Marksman, #6131)
   * do that for a clean file, so it is no error, but it is no proof of a clean file either.
   */
  readonly unanswered?: true
  /** Why the file's types were not checked, or not all of them. */
  readonly notChecked?: string
}

export interface LspClientOptions extends LspClientTimeoutOptions {
  readonly diagnosticsFreshnessTimeoutMs?: number
  /** Replaces the freshness window for a check during which the server reported that it was loading. */
  readonly projectLoadingTimeoutMs?: number
  readonly versionlessPublishQuiescenceMs?: number
  readonly timerProvider?: TimerProvider
}

export class LspClient extends LspClientConnection {
  private readonly diagnosticPullErrors: Error[] = []
  private readonly documents: WorkspaceDocumentState
  private readonly workspaceMutations: WorkspaceMutationController
  private readonly diagnosticsFreshnessTimeoutMs: number
  private readonly projectLoadingTimeoutMs: number

  constructor(root: string, server: ResolvedServer, options: LspClientOptions = {}) {
    super(root, server, options)
    this.diagnosticsFreshnessTimeoutMs = options.diagnosticsFreshnessTimeoutMs ?? DIAGNOSTICS_FRESHNESS_TIMEOUT_MS
    this.projectLoadingTimeoutMs = options.projectLoadingTimeoutMs ?? PROJECT_LOADING_TIMEOUT_MS
    this.documents = new WorkspaceDocumentState(
      (method, params) => this.sendNotification(method, params),
      (uri) => this.diagnosticsStore.delete(uri),
      {
        timerProvider: this.timerProvider,
        versionlessPublishQuiescenceMs: options.versionlessPublishQuiescenceMs ?? VERSIONLESS_PUBLISH_QUIESCENCE_MS,
      },
    )
    this.workspaceMutations = new WorkspaceMutationController(root, this.documents)
    this.setWorkspaceApplyEditHandler((params) => this.workspaceMutations.handleApplyEdit(params))
  }

  getDiagnosticPullErrors(): readonly Error[] {
    return this.diagnosticPullErrors
  }

  async openFile(filePath: string): Promise<void> {
    const absPath = this.resolveWorkspacePath(filePath)
    await this.documents.openFile(absPath)
  }

  getOpenDocumentVersion(filePath: string): number | undefined {
    return this.documents.getVersion(this.resolveWorkspacePath(filePath))
  }

  override getStoredDiagnostics(uri: string): Diagnostic[] {
    return [...this.documents.getStoredDiagnostics(uri)]
  }

  setWorkspaceEditIo(io: Partial<WorkspaceEditCommitIo>): void {
    this.workspaceMutations.setIo(io)
  }

  protected override handlePublishDiagnostics(params: {
    readonly uri: string
    readonly diagnostics: readonly Diagnostic[]
    readonly version?: number
  }): void {
    super.handlePublishDiagnostics(params)
    this.documents.recordPublishedDiagnostics(params)
  }

  async definition(
    filePath: string,
    line: number,
    character: number,
    signal?: AbortSignal,
  ): Promise<Location | LocationLink | Array<Location | LocationLink> | null> {
    const absPath = this.resolveWorkspacePath(filePath)
    await this.openFile(absPath)
    const options = signal === undefined ? {} : { signal }
    return this.sendRequest<Location | LocationLink | Array<Location | LocationLink> | null>(
      "textDocument/definition",
      {
        textDocument: { uri: pathToFileURL(absPath).href },
        position: { line: line - 1, character },
      },
      options,
    )
  }

  async references(
    filePath: string,
    line: number,
    character: number,
    includeDeclaration = true,
    signal?: AbortSignal,
  ): Promise<Location[]> {
    const absPath = this.resolveWorkspacePath(filePath)
    await this.openFile(absPath)
    const options = signal === undefined ? {} : { signal }
    return this.sendRequest<Location[]>(
      "textDocument/references",
      {
        textDocument: { uri: pathToFileURL(absPath).href },
        position: { line: line - 1, character },
        context: { includeDeclaration },
      },
      options,
    )
  }

  async documentSymbols(filePath: string, signal?: AbortSignal): Promise<Array<DocumentSymbol | SymbolInfo>> {
    const absPath = this.resolveWorkspacePath(filePath)
    await this.openFile(absPath)
    const options = signal === undefined ? {} : { signal }
    return this.sendRequest<Array<DocumentSymbol | SymbolInfo>>(
      "textDocument/documentSymbol",
      {
        textDocument: { uri: pathToFileURL(absPath).href },
      },
      options,
    )
  }

  /**
   * Requests whole-document formatting edits, returning null when the server never advertised the
   * capability so callers can report unavailability instead of surfacing a method-not-found error.
   */
  async formatDocument(filePath: string, options: FormattingOptions, signal?: AbortSignal): Promise<TextEdit[] | null> {
    if (!this.isDocumentFormattingSupported()) return null
    const absPath = this.resolveWorkspacePath(filePath)
    await this.openFile(absPath)
    const requestOptions = signal === undefined ? {} : { signal }
    const edits = await this.sendRequest<TextEdit[] | null>(
      "textDocument/formatting",
      {
        textDocument: { uri: pathToFileURL(absPath).href },
        options,
      },
      requestOptions,
    )
    return edits ?? []
  }

  async workspaceSymbols(query: string, signal?: AbortSignal): Promise<SymbolInfo[]> {
    const options = signal === undefined ? {} : { signal }
    return this.sendRequest<SymbolInfo[]>("workspace/symbol", { query }, options)
  }

  private isUnsupportedDiagnosticPullError(error: unknown): boolean {
    if (!(error instanceof Error)) return false
    const code = "code" in error && typeof error.code === "number" ? error.code : undefined
    if (code === -32601) return true
    return /unsupported|not supported|method not found|unknown request/i.test(error.message)
  }

  private freshnessTimeout(absPath: string): LspDiagnosticsResult {
    return {
      items: [],
      transientError: {
        kind: "freshness_timeout",
        message: `${UNCONFIRMED_DIAGNOSTICS_PREFIX}timed out waiting for fresh diagnostics for ${absPath} within ${this.diagnosticsFreshnessTimeoutMs}ms.`,
      },
    }
  }

  private publishesSyntaxCheckFirst(): boolean {
    return this.serverId() === "typescript"
  }

  private projectLoadingTimeout(absPath: string): LspDiagnosticsResult {
    const waited = `${Math.round(this.projectLoadingTimeoutMs / 1000)}s`
    const why = this.serverProgress().active
      ? `is still loading the project after ${waited}`
      : `loaded the project but gave no answer within ${waited}`
    return {
      items: [],
      transientError: {
        kind: "project_loading",
        message: `${UNCONFIRMED_DIAGNOSTICS_PREFIX}${this.serverId()} ${why}, so ${absPath} was not checked. Try again later, or run the project's own check.`,
      },
    }
  }

  private parseDiagnosticPullReport(value: { items?: Diagnostic[]; kind?: string; resultId?: string } | null):
    | {
        readonly type: "full"
        readonly diagnostics: readonly Diagnostic[]
        readonly resultId?: string
      }
    | {
        readonly type: "unchanged"
        readonly resultId?: string
      } {
    if (value?.kind === "unchanged") {
      return {
        type: "unchanged",
        ...(value.resultId === undefined ? {} : { resultId: value.resultId }),
      }
    }
    if (!Array.isArray(value?.items)) {
      throw new Error(
        `${UNCONFIRMED_DIAGNOSTICS_PREFIX}${this.serverId()} answered textDocument/diagnostic without a list of diagnostics.`,
      )
    }
    return {
      type: "full",
      diagnostics: value.items,
      ...(value.resultId === undefined ? {} : { resultId: value.resultId }),
    }
  }

  async diagnostics(filePath: string, signal?: AbortSignal): Promise<LspDiagnosticsResult> {
    signal?.throwIfAborted()
    const absPath = this.resolveWorkspacePath(filePath)
    const uri = pathToFileURL(absPath).href
    await this.openFile(absPath)
    const startedAt = this.timerProvider.now()
    const progressStarts = this.serverProgress().starts
    let sawLoading = false
    const remaining = (): number => {
      const progress = this.serverProgress()
      sawLoading ||= progress.active || progress.starts > progressStarts
      const windowMs = sawLoading ? this.projectLoadingTimeoutMs : this.diagnosticsFreshnessTimeoutMs
      return startedAt + windowMs - this.timerProvider.now()
    }
    const timedOut = (): LspDiagnosticsResult =>
      sawLoading ? this.projectLoadingTimeout(absPath) : this.freshnessTimeout(absPath)

    for (;;) {
      signal?.throwIfAborted()
      const snapshot = this.documents.captureDiagnosticSnapshot(absPath)
      if (!snapshot) return this.freshnessTimeout(absPath)
      const push = this.documents.resolvePushDiagnostics(snapshot)
      let pushFallbackOnly = !this.isDiagnosticPullSupported()
      // What a server that is asked through tsserver has published so far may be its syntax check alone.
      const publishedInFull =
        push.status === "ready" &&
        !this.asksTsserver() &&
        (push.diagnostics.length > 0 || !pushFallbackOnly || !this.publishesSyntaxCheckFirst())
      if (publishedInFull) return { items: [...push.diagnostics] }

      if (!pushFallbackOnly) {
        const cached = this.documents.getPullCache(snapshot)
        try {
          const remainingMs = remaining()
          if (remainingMs <= 0) return timedOut()
          const requestOptions = (): { timeoutMs: number; signal?: AbortSignal } => ({
            timeoutMs: Math.max(1, remaining()),
            ...(signal === undefined ? {} : { signal }),
          })
          const result = this.asksTsserver()
            ? {
                items: await tsserverDiagnostics(
                  (command, args) =>
                    this.sendRequest(
                      "workspace/executeCommand",
                      { command: TSSERVER_REQUEST_COMMAND, arguments: [command, args] },
                      requestOptions(),
                    ),
                  // The path the file was opened under: tsserver knows no other name for it.
                  snapshot.path,
                ),
              }
            : await this.sendRequest<{ items?: Diagnostic[]; kind?: string; resultId?: string } | null>(
                "textDocument/diagnostic",
                {
                  textDocument: { uri },
                  ...(cached?.resultId === undefined ? {} : { previousResultId: cached.resultId }),
                },
                requestOptions(),
              )
          if (!this.documents.isCurrentSnapshot(snapshot)) continue
          const report = this.parseDiagnosticPullReport(result)
          if (report.type === "full") {
            this.documents.recordPullDiagnostics(snapshot, {
              kind: "full",
              diagnostics: report.diagnostics,
              ...(report.resultId === undefined ? {} : { resultId: report.resultId }),
            })
            return { items: [...report.diagnostics] }
          }
          if (cached !== null && cached.documentVersion === snapshot.version && cached.resultId === report.resultId) {
            return { items: [...cached.diagnostics] }
          }
        } catch (error) {
          if (!this.asksTsserver() && this.isUnsupportedDiagnosticPullError(error)) {
            this.setDiagnosticPullSupported(false)
            // A publish may have landed while the pull was in flight. Re-capture the
            // snapshot and re-resolve push state instead of deciding on the stale ones.
            continue
          } else if (error instanceof LspRequestTimeoutError) {
            // The window grew because the server is loading the project: ask again with what is left of it.
            if (remaining() > 0) continue
            pushFallbackOnly = true
          } else {
            this.diagnosticPullErrors.push(error instanceof Error ? error : new Error(String(error)))
            throw error
          }
        }
      }

      if (!pushFallbackOnly) continue

      const remainingMs = remaining()
      if (remainingMs <= 0) {
        const exited = this.exitError()
        if (exited) throw exited
        // A server that never advertised pull diagnostics (or rejected the pull
        // method) and has never published for this document may stay silent for a
        // clean file (e.g. Marksman, #6131). Resolve with the version-current
        // pull cache or as unanswered instead of a freshness timeout; a stale
        // pull cache from an older document version is never returned. Servers
        // that have published before keep timing out via publishGeneration > 0,
        // and a hung advertised pull keeps timing out because pull stays supported.
        // One that was loading the project is not silent, it has not got to the file yet.
        // A typescript-language-server that takes no tsserver requests stays silent, or publishes
        // an empty syntax check, for a clean file and for one it is still checking alike.
        const silent = snapshot.publishGeneration === 0 || this.publishesSyntaxCheckFirst()
        if (!sawLoading && !this.isDiagnosticPullSupported() && silent) {
          const cached = this.documents.getPullCache(snapshot)
          return cached === null ? { items: [], unanswered: true } : { items: [...cached.diagnostics] }
        }
        return timedOut()
      }
      const waitMs = push.status === "wait" ? Math.min(push.waitMs, remainingMs) : remainingMs
      await waitForDiagnosticsActivity(this.documents.waitForDiagnosticsActivity(snapshot, waitMs), signal)
    }
  }

  async prepareRename(
    filePath: string,
    line: number,
    character: number,
    signal?: AbortSignal,
  ): Promise<PrepareRenameResult | PrepareRenameDefaultBehavior | Range | null> {
    const absPath = this.resolveWorkspacePath(filePath)
    await this.openFile(absPath)
    const options = signal === undefined ? {} : { signal }
    return this.sendRequest<PrepareRenameResult | PrepareRenameDefaultBehavior | Range | null>(
      "textDocument/prepareRename",
      {
        textDocument: { uri: pathToFileURL(absPath).href },
        position: { line: line - 1, character },
      },
      options,
    )
  }

  async rename(
    filePath: string,
    line: number,
    character: number,
    newName: string,
    signal?: AbortSignal,
  ): Promise<LspRenameResult> {
    const absPath = this.resolveWorkspacePath(filePath)
    await this.openFile(absPath)
    const acquired = this.workspaceMutations.acquire(signal)
    if (!acquired.success) return { edit: null, apply: acquired.result }
    const preCommitSignal = createPreCommitAbortSignal(signal, () =>
      this.workspaceMutations.isBeforeCommit(acquired.lease),
    )
    try {
      const renameParams = {
        textDocument: { uri: pathToFileURL(absPath).href },
        position: { line: line - 1, character },
        newName,
      }
      const edit =
        preCommitSignal === undefined
          ? await this.sendRequest<WorkspaceEdit | null>("textDocument/rename", renameParams)
          : await this.sendRequest<WorkspaceEdit | null>("textDocument/rename", renameParams, {
              signal: preCommitSignal.signal,
            })
      return await this.workspaceMutations.reconcileRename(acquired.lease, edit)
    } finally {
      preCommitSignal?.dispose()
      this.workspaceMutations.release(acquired.lease)
    }
  }

  private resolveWorkspacePath(filePath: string): string {
    return resolve(this.root, filePath)
  }
}

function waitForDiagnosticsActivity(wait: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return wait
  if (signal.aborted) return Promise.reject(abortError(signal))
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener("abort", onAbort)
      reject(abortError(signal))
    }
    signal.addEventListener("abort", onAbort, { once: true })
    wait.then(
      () => {
        signal.removeEventListener("abort", onAbort)
        resolve()
      },
      (error) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}

function createPreCommitAbortSignal(
  source: AbortSignal | undefined,
  isBeforeCommit: () => boolean,
): { readonly signal: AbortSignal; readonly dispose: () => void } | undefined {
  if (!source) return undefined
  const controller = new AbortController()
  const onAbort = (): void => {
    if (isBeforeCommit() && !controller.signal.aborted) controller.abort(preCommitAbortReason(source))
  }
  if (source.aborted) onAbort()
  else source.addEventListener("abort", onAbort, { once: true })
  return {
    signal: controller.signal,
    dispose: () => source.removeEventListener("abort", onAbort),
  }
}

function preCommitAbortReason(source: AbortSignal): Error {
  const reason = source.reason
  if (reason instanceof Error && reason.name !== "AbortError") return reason
  return new Error("LSP request cancelled before workspace edit commit")
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason
  if (reason instanceof Error) return reason
  const error = new Error(typeof reason === "string" ? reason : "operation cancelled")
  error.name = "AbortError"
  return error
}
