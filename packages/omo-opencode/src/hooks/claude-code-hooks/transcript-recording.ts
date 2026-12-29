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

const transcriptWrites = new Map<string, Promise<void>>()

export function pendingTranscriptWrites(sessionId: string): Promise<void> | undefined {
  return transcriptWrites.get(sessionId)
}

export function loadHookConfigsAndRecord(
  config: PluginConfig,
  sessionId: string,
  entry: Omit<TranscriptEntry, "timestamp">,
) {
  const timestamp = new Date().toISOString()
  const configs = Promise.resolve().then(async () => ({
    claudeConfig: await loadClaudeHooksConfig(),
    extendedConfig: await loadPluginExtendedConfig(),
  }))
  if (isHookDisabled(config, "Stop") && isHookDisabled(config, "PostToolUse")) return configs

  const previous = transcriptWrites.get(sessionId)
  const recorded = Promise.all([previous, configs]).then(([, loaded]) => {
    if (recordsTranscript(config, loaded.claudeConfig, loaded.extendedConfig)) {
      appendTranscriptEntry(sessionId, { ...entry, timestamp })
    }
    return loaded
  })
  // A rejected config can settle before the preceding write. Keep its place in the chain.
  const tail = Promise.allSettled([previous, recorded]).then(() => {
    if (transcriptWrites.get(sessionId) === tail) transcriptWrites.delete(sessionId)
  })
  transcriptWrites.set(sessionId, tail)
  return recorded
}
