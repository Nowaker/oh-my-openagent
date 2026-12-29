import { findMatchingHooks, isHookDisabled } from "../../shared"
import { loadClaudeHooksConfig } from "./config"
import { isHookCommandDisabled, loadPluginExtendedConfig, type PluginExtendedConfig } from "./config-loader"
import { getHookIdentifier } from "./dispatch-hook"
import type { ClaudeHooksConfig, HookAction, PluginConfig } from "./types"

export function transcriptHookActions(
  event: "Stop" | "PostToolUse",
  configs: { claude: ClaudeHooksConfig | null; extended?: PluginExtendedConfig | null },
  toolName?: string,
): HookAction[] {
  if (!configs.claude) return []
  return findMatchingHooks(configs.claude, event, toolName).flatMap(({ hooks }) =>
    (hooks ?? []).filter((hook) => {
      const target = hook?.type === "command" ? hook.command : hook?.type === "http" ? hook.url : undefined
      return typeof target === "string" && target.trim() !== "" &&
        !isHookCommandDisabled(event, getHookIdentifier(hook), configs.extended ?? null)
    }),
  )
}

export function recordsTranscript(
  config: PluginConfig,
  claude: ClaudeHooksConfig | null,
  extended: PluginExtendedConfig | null,
): boolean {
  return (["Stop", "PostToolUse"] as const).some((event) =>
    !isHookDisabled(config, event) && transcriptHookActions(event, { claude, extended }).length > 0,
  )
}

export async function hasTranscriptConsumer(config: PluginConfig): Promise<boolean> {
  if (isHookDisabled(config, "Stop") && isHookDisabled(config, "PostToolUse")) return false
  return recordsTranscript(config, await loadClaudeHooksConfig(), await loadPluginExtendedConfig())
}
