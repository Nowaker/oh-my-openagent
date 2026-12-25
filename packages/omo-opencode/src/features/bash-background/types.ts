/** `shell.background.started`, published by the opencode fork's bash tool. */
export type BashBackgroundStarted = {
  sessionID: string
  messageID: string
  callID: string
  id: string
  command: string
  outputPath: string
  reason: "requested" | "timeout" | "user"
  timeoutMs: number | null
  cancelToolReceipt?: 1
  /** When the command itself started, also for one an earlier opencode started. */
  startedAt?: number
}

/** `shell.background.kept`: the command outlives this opencode. */
export type BashBackgroundKept = { sessionID: string; id: string }

/** `shell.background.exited`: `output` is the tail of what the command printed. */
export type BashBackgroundExited = {
  sessionID: string
  id: string
  command: string
  status: "completed" | "failed" | "timeout" | "cancelled" | "lost"
  exitCode?: number
  durationMs: number
  outputPath: string
  output: string
}

export type BashBackgroundRecord = BashBackgroundStarted & { startedAt: number; survivesRestart?: true }

export type BashBackgroundCancelRequest = {
  readonly jobID: string
  readonly toolResultForSessionID?: string
}
