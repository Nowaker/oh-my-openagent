import { findMatchingHooks, isHookDisabled, log } from "../../shared"
import { loadClaudeHooksConfig } from "./config"
import { isHookCommandDisabled, loadPluginExtendedConfig, type PluginExtendedConfig } from "./config-loader"
import { getHookIdentifier } from "./dispatch-hook"
import { appendTranscriptEntry } from "./transcript"
import type { ClaudeHooksConfig, HookAction, PluginConfig, TranscriptEntry } from "./types"

export function transcriptHookActions(
  event: "Stop" | "PostToolUse",
  configs: { claude: ClaudeHooksConfig | null; extended?: PluginExtendedConfig | null; logSkipped?: boolean },
  toolName?: string,
): HookAction[] {
  if (!configs.claude) return []
  return findMatchingHooks(configs.claude, event, toolName).flatMap(({ hooks }) =>
    (hooks ?? []).filter((hook) => {
      const target = hook?.type === "command" ? hook.command : hook?.type === "http" ? hook.url : undefined
      if (typeof target !== "string" || target.trim() === "") return false
      const identifier = getHookIdentifier(hook)
      if (!isHookCommandDisabled(event, identifier, configs.extended ?? null)) return true
      if (configs.logSkipped) log(`${event} hook skipped (disabled by config)`, { hook: identifier })
      return false
    }),
  )
}

function recordsTranscript(
  config: PluginConfig,
  claude: ClaudeHooksConfig | null,
  extended: PluginExtendedConfig | null,
): boolean {
  return (["Stop", "PostToolUse"] as const).some((event) =>
    !isHookDisabled(config, event) && transcriptHookActions(event, { claude, extended }).length > 0,
  )
}

const MAX_BUFFERED_ENTRIES = 500

function writeEntry(sessionId: string, entry: TranscriptEntry): void {
  try {
    appendTranscriptEntry(sessionId, entry)
  } catch (error) {
    log("Failed to append hook transcript entry", { sessionId, error })
  }
}

export class TranscriptRecording {
  private buffered: { sessionId: string; entry: TranscriptEntry }[] = []
  private recording: boolean | undefined
  private discoveryRead: number | undefined
  private nextRead = 0
  private observedRead = 0

  constructor(private readonly config: PluginConfig, private readonly directory: string) {}

  private settleRecording(enabled: boolean): void {
    this.recording = enabled
    if (enabled) {
      for (const { sessionId, entry } of this.buffered) writeEntry(sessionId, entry)
    }
    this.buffered = []
  }

  async loadHookConfigs() {
    const read = ++this.nextRead
    try {
      const claudeConfig = await loadClaudeHooksConfig(undefined, this.directory)
      const extendedConfig = await loadPluginExtendedConfig(this.directory)
      if (read > this.observedRead) {
        const enabled = recordsTranscript(this.config, claudeConfig, extendedConfig)
        this.observedRead = read
        this.settleRecording(enabled)
      }
      return { claudeConfig, extendedConfig }
    } catch (error) {
      if (read > this.observedRead && this.recording === undefined) this.settleRecording(true)
      throw error
    }
  }

  recordHookTranscript(
    record: { sessionId: string; entry: Omit<TranscriptEntry, "timestamp"> },
    dispatchLoadsConfig: boolean,
  ): void {
    if (isHookDisabled(this.config, "Stop") && isHookDisabled(this.config, "PostToolUse")) return
    if (this.recording === false) return
    const entry = { ...record.entry, timestamp: new Date().toISOString() }
    if (this.recording === true) {
      writeEntry(record.sessionId, entry)
      return
    }
    if (this.buffered.length === MAX_BUFFERED_ENTRIES) this.buffered.shift()
    this.buffered.push({ sessionId: record.sessionId, entry })
    if (dispatchLoadsConfig || this.discoveryRead !== undefined) return

    const read = this.nextRead + 1
    this.discoveryRead = read
    void this.loadHookConfigs().catch((error: unknown) => {
      log("Failed to discover hook transcript configuration", { error })
    }).finally(() => {
      if (this.discoveryRead === read) this.discoveryRead = undefined
    })
  }

  dropBufferedTranscript(sessionId: string): void {
    this.buffered = this.buffered.filter((record) => record.sessionId !== sessionId)
  }

  reset(): void {
    this.observedRead = this.nextRead
    this.recording = undefined
    this.discoveryRead = undefined
    this.buffered = []
  }
}
