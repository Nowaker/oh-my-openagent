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
let buffered: { sessionId: string; entry: TranscriptEntry }[] = []
let recording: boolean | undefined
let discoveryRead: number | undefined
let nextRead = 0
let observedRead = 0

function writeEntry(sessionId: string, entry: TranscriptEntry): void {
  try {
    appendTranscriptEntry(sessionId, entry)
  } catch (error) {
    log("Failed to append hook transcript entry", { sessionId, error })
  }
}

function settleRecording(enabled: boolean): void {
  recording = enabled
  if (enabled) {
    for (const { sessionId, entry } of buffered) writeEntry(sessionId, entry)
  }
  buffered = []
}

export async function loadHookConfigs(config: PluginConfig) {
  const read = ++nextRead
  try {
    const claudeConfig = await loadClaudeHooksConfig()
    const extendedConfig = await loadPluginExtendedConfig()
    if (read > observedRead) {
      const enabled = recordsTranscript(config, claudeConfig, extendedConfig)
      observedRead = read
      settleRecording(enabled)
    }
    return { claudeConfig, extendedConfig }
  } catch (error) {
    if (read > observedRead && recording === undefined) settleRecording(true)
    throw error
  }
}

export function recordHookTranscript(
  config: PluginConfig,
  record: { sessionId: string; entry: Omit<TranscriptEntry, "timestamp"> },
  dispatchLoadsConfig: boolean,
): void {
  if (isHookDisabled(config, "Stop") && isHookDisabled(config, "PostToolUse")) return
  if (recording === false) return
  const entry = { ...record.entry, timestamp: new Date().toISOString() }
  if (recording === true) {
    writeEntry(record.sessionId, entry)
    return
  }
  if (buffered.length === MAX_BUFFERED_ENTRIES) buffered.shift()
  buffered.push({ sessionId: record.sessionId, entry })
  if (dispatchLoadsConfig || discoveryRead !== undefined) return

  const read = nextRead + 1
  discoveryRead = read
  void loadHookConfigs(config).catch((error: unknown) => {
    log("Failed to discover hook transcript configuration", { error })
  }).finally(() => {
    if (discoveryRead === read) discoveryRead = undefined
  })
}

export function dropBufferedTranscript(sessionId: string): void {
  buffered = buffered.filter((record) => record.sessionId !== sessionId)
}

export function resetTranscriptRecording(): void {
  observedRead = nextRead
  recording = undefined
  discoveryRead = undefined
  buffered = []
}
