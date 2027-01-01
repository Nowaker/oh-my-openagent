import { reportBestEffortCleanupError } from "./cleanup-errors.js"
import { realTimerProvider } from "./timer-provider.js"
import type { TimerProvider } from "./timer-provider.js"
import {
  INIT_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
  START_DECISION_MS,
  STOP_HARD_KILL_TIMEOUT_MS,
  STOP_SIGKILL_GRACE_MS,
} from "./constants.js"
import { LspConnectionClosedError, LspProcessExitedError, LspRequestTimeoutError } from "./errors.js"
import { JsonRpcConnection } from "./json-rpc-connection.js"
import { type SpawnedProcess, spawnProcess } from "./process.js"
import {
  createLspSpawnEnv,
  GENERAL_SETTINGS,
  parseConfigurationItems,
  parseDiagnosticsParams,
} from "./transport-protocol.js"
import type { Diagnostic, ResolvedServer } from "./types.js"
import type { WorkspaceApplyEditResponse } from "./workspace-mutation-controller.js"

export { createLspSpawnEnv } from "./transport-protocol.js"

export interface LspClientTimeoutOptions {
  requestTimeoutMs?: number
  initializeTimeoutMs?: number
  timerProvider?: TimerProvider
}

const OUT_OF_MEMORY_MESSAGE = "JavaScript heap out of memory"

type WorkspaceApplyEditHandler = (params: unknown) => Promise<WorkspaceApplyEditResponse>

class LspClientNotStartedError extends Error {
  override readonly name = "LspClientNotStartedError"

  constructor(
    readonly serverId: string,
    readonly root: string,
  ) {
    super("LSP client not started")
  }
}

export class LspClientTransport {
  protected proc: SpawnedProcess | null = null
  protected connection: JsonRpcConnection | null = null
  protected readonly stderrBuffer: string[] = []
  protected processExited = false
  private outOfMemory = false
  /** The end of what each output said last, for a message that arrives in two pieces. */
  private readonly lastWords = { stderr: "", log: "" }
  protected readonly diagnosticsStore = new Map<string, Diagnostic[]>()
  protected readonly requestTimeoutMs: number
  protected readonly initializeTimeoutMs: number
  protected readonly timerProvider: TimerProvider
  private workspaceApplyEditHandler: WorkspaceApplyEditHandler | null = null
  private diagnosticPullSupported = false
  private documentFormattingSupported = false
  private readonly activeProgress = new Set<string>()
  private progressStarts = 0
  private readonly requestsInFlight = new Set<AbortController>()

  constructor(
    protected readonly root: string,
    protected readonly server: ResolvedServer,
    timeouts: LspClientTimeoutOptions = {},
  ) {
    this.requestTimeoutMs = timeouts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS
    this.initializeTimeoutMs = timeouts.initializeTimeoutMs ?? INIT_TIMEOUT_MS
    this.timerProvider = timeouts.timerProvider ?? realTimerProvider
  }

  serverId(): string {
    return this.server.id
  }

  /** Whether the server reports work in progress, and how often it started some: `$/progress`, which servers send while they load a project. */
  protected serverProgress(): { readonly active: boolean; readonly starts: number } {
    return { active: this.activeProgress.size > 0, starts: this.progressStarts }
  }

  private recordProgress(params: unknown): void {
    if (typeof params !== "object" || params === null || !("token" in params) || !("value" in params)) return
    const { token, value } = params
    if (typeof value !== "object" || value === null || !("kind" in value)) return
    if (value.kind === "begin") {
      this.activeProgress.add(String(token))
      this.progressStarts += 1
    } else if (value.kind === "end") {
      this.activeProgress.delete(String(token))
    }
  }

  pid(): number | undefined {
    return this.proc?.pid
  }

  command(): string[] {
    return [...this.server.command]
  }

  protected setWorkspaceApplyEditHandler(handler: WorkspaceApplyEditHandler): void {
    this.workspaceApplyEditHandler = handler
  }

  protected hasWorkspaceApplyEditHandler(): boolean {
    return this.workspaceApplyEditHandler !== null
  }

  protected setDiagnosticPullSupported(supported: boolean): void {
    this.diagnosticPullSupported = supported
  }

  protected isDiagnosticPullSupported(): boolean {
    return this.diagnosticPullSupported
  }

  protected setDocumentFormattingSupported(supported: boolean): void {
    this.documentFormattingSupported = supported
  }

  isDocumentFormattingSupported(): boolean {
    return this.documentFormattingSupported
  }

  protected handlePublishDiagnostics(params: {
    readonly uri: string
    readonly diagnostics: readonly Diagnostic[]
    readonly version?: number
  }): void {
    this.diagnosticsStore.set(params.uri, [...params.diagnostics])
  }

  async start(): Promise<void> {
    const env = createLspSpawnEnv(this.root, {
      ...process.env,
      ...this.server.env,
    })

    this.proc = spawnProcess(this.server.command, {
      cwd: this.root,
      env,
    })
    this.startStderrReading()

    if (this.proc.exitCode !== null) {
      const stderr = this.stderrBuffer.join("\n")
      throw new LspProcessExitedError(this.server.id, this.root, this.proc.exitCode, stderr.slice(-2000))
    }

    // Without this a request to a server that dies waits out its whole timeout.
    void this.proc.exited.then(() => {
      for (const request of this.requestsInFlight) request.abort(this.exitError())
    })

    this.connection = new JsonRpcConnection(this.proc.stdout, this.proc.stdin)

    this.connection.onNotification("textDocument/publishDiagnostics", (params) => {
      const diagnosticsParams = parseDiagnosticsParams(params)
      if (diagnosticsParams?.uri) {
        this.handlePublishDiagnostics(diagnosticsParams)
      }
    })

    this.connection.onNotification("window/logMessage", (params) => {
      if (typeof params === "object" && params !== null && "message" in params)
        this.noteOutOfMemory("log", params.message)
    })
    this.connection.onNotification("$/progress", (params) => this.recordProgress(params))

    this.connection.onRequest("workspace/configuration", (params) => {
      const items = parseConfigurationItems(params)
      const settings = this.server.settings ?? GENERAL_SETTINGS
      return items.map(({ section }) => (section === undefined ? {} : (settings[section] ?? {})))
    })

    this.connection.onRequest("client/registerCapability", () => null)
    this.connection.onRequest("window/workDoneProgress/create", () => null)
    if (this.workspaceApplyEditHandler) {
      this.connection.onRequest("workspace/applyEdit", this.workspaceApplyEditHandler)
    }

    this.connection.onClose(() => {
      this.processExited = true
    })

    this.connection.onError((error) => {
      reportBestEffortCleanupError("connection error notification", error)
    })

    this.connection.listen()
  }

  protected startStderrReading(): void {
    if (!this.proc) return
    this.proc.stderr.setEncoding("utf-8")
    this.proc.stderr.on("data", (chunk: string) => {
      this.noteOutOfMemory("stderr", chunk)
      this.stderrBuffer.push(chunk)
      if (this.stderrBuffer.length > 100) {
        this.stderrBuffer.shift()
      }
    })
  }

  private isConnectionClosedError(error: unknown): error is Error {
    if (!(error instanceof Error)) {
      return false
    }
    const code = "code" in error && typeof error.code === "string" ? error.code : undefined
    return (
      code === "ERR_STREAM_DESTROYED" ||
      /connection closed|connection is disposed|stream was destroyed/i.test(error.message)
    )
  }

  protected sendRequest<T>(method: string): Promise<T>
  protected sendRequest<T>(method: string, params: unknown): Promise<T>
  protected sendRequest<T>(
    method: string,
    params: unknown,
    options: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T>
  protected async sendRequest<T>(
    method: string,
    ...args: [] | [unknown] | [unknown, { timeoutMs?: number; signal?: AbortSignal }]
  ): Promise<T> {
    if (!this.connection) throw new LspClientNotStartedError(this.server.id, this.root)

    const exited = this.exitError()
    if (exited) throw exited

    const options = args[1]
    const timeoutMs = options?.timeoutMs ?? this.requestTimeoutMs
    const timeoutController = new AbortController()
    const timeoutHandle = this.timerProvider.setTimeout(() => {
      const stderrTail = this.stderrBuffer.slice(-5).join("\n")
      timeoutController.abort(new LspRequestTimeoutError(method, stderrTail || undefined))
    }, timeoutMs)
    const combinedSignal = combineAbortSignals(options?.signal, timeoutController.signal)
    this.requestsInFlight.add(timeoutController)

    try {
      const result =
        args.length === 0
          ? await this.connection.sendRequest<T>(method, undefined, { signal: combinedSignal.signal })
          : await this.connection.sendRequest<T>(method, args[0], { signal: combinedSignal.signal })
      return result
    } catch (error) {
      const exitedMeanwhile = this.exitError()
      if (exitedMeanwhile) throw exitedMeanwhile
      if (this.isConnectionClosedError(error)) {
        throw new LspConnectionClosedError(this.server.id, this.root, error.message)
      }
      throw error
    } finally {
      this.timerProvider.clearTimeout(timeoutHandle)
      this.requestsInFlight.delete(timeoutController)
      combinedSignal.dispose()
    }
  }

  protected sendNotification(method: string): Promise<void>
  protected sendNotification(method: string, params: unknown): Promise<void>
  protected async sendNotification(method: string, ...args: [] | [unknown]): Promise<void> {
    if (!this.connection) return
    if (this.processExited || (this.proc && this.proc.exitCode !== null)) return
    try {
      if (args.length === 0) {
        await this.connection.sendNotification(method)
      } else {
        await this.connection.sendNotification(method, args[0])
      }
    } catch (error) {
      if (this.isConnectionClosedError(error)) {
        throw new LspConnectionClosedError(this.server.id, this.root, error.message)
      }
      throw error
    }
  }

  /** Why nothing can be asked of the server any more, once its process has exited. */
  protected exitError(): LspProcessExitedError | null {
    if (!this.processExited && (this.proc === null || this.proc.exitCode === null)) return null
    const stderrTail = this.stderrBuffer.slice(-10).join("\n")
    return new LspProcessExitedError(this.server.id, this.root, this.proc?.exitCode ?? null, stderrTail || undefined)
  }

  /**
   * Whether the server said that it reached its JavaScript heap limit, which it does not survive. Settled once
   * `stop()` is. typescript-language-server passes on in a log message what its tsserver wrote to stderr.
   */
  ranOutOfMemory(): boolean {
    return this.outOfMemory
  }

  private noteOutOfMemory(source: "stderr" | "log", output: unknown): void {
    if (typeof output !== "string") return
    // typescript-language-server puts its own names in front of every piece it passes on.
    const said = this.lastWords[source] + output.replace(/^(?:\[[\w-]+\] )+/, "")
    if (said.includes(OUT_OF_MEMORY_MESSAGE)) this.outOfMemory = true
    this.lastWords[source] = said.slice(-OUT_OF_MEMORY_MESSAGE.length)
  }

  isAlive(): boolean {
    return this.proc !== null && !this.processExited && this.proc.exitCode === null
  }

  async stop(): Promise<void> {
    if (this.connection) {
      try {
        await this.sendRequest<null>("shutdown")
      } catch (error) {
        reportBestEffortCleanupError("shutdown request", error instanceof Error ? error : String(error))
      }
      try {
        await this.sendNotification("exit")
      } catch (error) {
        reportBestEffortCleanupError("exit notification", error instanceof Error ? error : String(error))
      }
      try {
        this.connection.dispose()
      } catch (error) {
        reportBestEffortCleanupError("connection dispose", error instanceof Error ? error : String(error))
      }
      this.connection = null
    }

    const proc = this.proc
    if (proc) {
      this.proc = null
      let exitedBeforeTimeout = false
      try {
        proc.kill()
        let timeoutId: NodeJS.Timeout | undefined
        const timeoutPromise = new Promise<void>((resolve) => {
          timeoutId = setTimeout(resolve, STOP_HARD_KILL_TIMEOUT_MS)
        })
        await Promise.race([
          proc.exited
            .then(() => {
              exitedBeforeTimeout = true
            })
            .finally(() => {
              if (timeoutId) clearTimeout(timeoutId)
            }),
          timeoutPromise,
        ])
        if (!exitedBeforeTimeout) {
          try {
            proc.kill("SIGKILL")
            await Promise.race([
              proc.exited,
              new Promise<void>((resolve) => setTimeout(resolve, STOP_SIGKILL_GRACE_MS)),
            ])
          } catch (error) {
            reportBestEffortCleanupError("hard process kill", error instanceof Error ? error : String(error))
          }
        }
      } catch (error) {
        reportBestEffortCleanupError("process stop", error instanceof Error ? error : String(error))
      }
    }

    this.processExited = true
    this.diagnosticsStore.clear()
  }

  /** Whether `killGroup()` would end the server. False for one that has ended. */
  canKillGroup(): boolean {
    return this.isAlive() && this.proc?.ownsGroup() === true
  }

  /**
   * Ends the server and every helper in its process group with one SIGKILL, if the group is certainly its own;
   * says whether it did. To be called in the step after `reapingDone()`. Nothing gentler comes first: a server
   * that exits by itself takes the proof with it that the group is ours, and a helper would stay behind.
   */
  killGroup(): boolean {
    if (this.proc?.killOwnGroup() !== true) return false
    this.processExited = true
    return true
  }

  /** After `killGroup()`, until the server is gone. One that is partly in swap takes a while. */
  async goneAfterKill(): Promise<void> {
    const { proc, connection } = this
    this.proc = null
    this.connection = null
    try {
      connection?.dispose()
    } catch (error) {
      reportBestEffortCleanupError("connection dispose", error)
    }
    await this.exitsWithin(proc, START_DECISION_MS)
    this.diagnosticsStore.clear()
  }

  private async exitsWithin(proc: SpawnedProcess | null, timeoutMs: number): Promise<void> {
    let timer: ReturnType<TimerProvider["setTimeout"]> | undefined
    const late = new Promise<void>((resolve) => {
      timer = this.timerProvider.setTimeout(resolve, timeoutMs)
    })
    try {
      await Promise.race([proc?.exited, late])
    } finally {
      if (timer !== undefined) this.timerProvider.clearTimeout(timer)
    }
  }

  getStoredDiagnostics(uri: string): Diagnostic[] {
    return this.diagnosticsStore.get(uri) ?? []
  }
}

function combineAbortSignals(
  primary: AbortSignal | undefined,
  secondary: AbortSignal,
): { readonly signal: AbortSignal; readonly dispose: () => void } {
  const controller = new AbortController()
  const abortFrom = (signal: AbortSignal): void => {
    if (!controller.signal.aborted) controller.abort(signal.reason)
  }
  const onPrimaryAbort = (): void => {
    if (primary) abortFrom(primary)
  }
  const onSecondaryAbort = (): void => abortFrom(secondary)

  if (primary?.aborted) abortFrom(primary)
  else primary?.addEventListener("abort", onPrimaryAbort, { once: true })
  if (secondary.aborted) abortFrom(secondary)
  else secondary.addEventListener("abort", onSecondaryAbort, { once: true })

  return {
    signal: controller.signal,
    dispose: () => {
      primary?.removeEventListener("abort", onPrimaryAbort)
      secondary.removeEventListener("abort", onSecondaryAbort)
    },
  }
}
