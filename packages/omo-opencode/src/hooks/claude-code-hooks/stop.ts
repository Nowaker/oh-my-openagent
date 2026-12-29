import type { StopInput, StopOutput, ClaudeHooksConfig } from "./types"
import { dispatchHook } from "./dispatch-hook"
import { getTodoPath } from "./todo"
import type { PluginExtendedConfig } from "./config-loader"
import { transcriptHookActions } from "./transcript-recording"
import { normalizeHookText } from "./hook-text"

// Module-level state to track stop_hook_active per session
const stopHookActiveState = new Map<string, boolean>()

export function setStopHookActive(sessionId: string, active: boolean): void {
  stopHookActiveState.set(sessionId, active)
}

export function getStopHookActive(sessionId: string): boolean {
  return stopHookActiveState.get(sessionId) ?? false
}

export function clearStopHookActive(sessionId: string): void {
  stopHookActiveState.delete(sessionId)
}

export function clearAllStopHookActive(): void {
  stopHookActiveState.clear()
}

export interface StopContext {
  sessionId: string
  parentSessionId?: string
  cwd: string
  transcriptPath?: string
  permissionMode?: "default" | "acceptEdits" | "bypassPermissions"
  stopHookActive?: boolean
}

export interface StopResult {
  block: boolean
  reason?: string
  stopHookActive?: boolean
  permissionMode?: "default" | "plan" | "acceptEdits" | "bypassPermissions"
  injectPrompt?: string
}

export async function executeStopHooks(
  ctx: StopContext,
  config: ClaudeHooksConfig | null,
  extendedConfig?: PluginExtendedConfig | null,
): Promise<StopResult> {
  if (ctx.parentSessionId) {
    return { block: false }
  }

  const actions = transcriptHookActions("Stop", { claude: config, extended: extendedConfig, logSkipped: true })
  if (actions.length === 0) {
    return { block: false }
  }

  const stdinData: StopInput = {
    session_id: ctx.sessionId,
    transcript_path: ctx.transcriptPath,
    cwd: ctx.cwd,
    permission_mode: ctx.permissionMode ?? "bypassPermissions",
    hook_event_name: "Stop",
    stop_hook_active: stopHookActiveState.get(ctx.sessionId) ?? false,
    todo_path: getTodoPath(ctx.sessionId),
    hook_source: "opencode-plugin",
  }

  for (const hook of actions) {
    const result = await dispatchHook(hook, JSON.stringify(stdinData), ctx.cwd)

    // Check exit code first - exit code 2 means block
    if (result.exitCode === 2) {
      const reason = normalizeHookText(result.stderr) ?? normalizeHookText(result.stdout) ?? "Blocked by stop hook"
      return {
        block: true,
        reason,
        injectPrompt: reason,
      }
    }

    if (result.stdout) {
      try {
        const output = JSON.parse(result.stdout || "{}") as StopOutput
        if (output.stop_hook_active !== undefined) {
          stopHookActiveState.set(ctx.sessionId, output.stop_hook_active)
        }
        const isBlock = output.decision === "block"
        // Only return early if the hook explicitly blocks - non-blocking hooks
        // should not prevent subsequent hooks from executing (matches Claude Code behavior)
        if (isBlock) {
          const reason = normalizeHookText(output.reason)
          const injectPrompt = normalizeHookText(output.inject_prompt) ?? reason
          return {
            block: true,
            reason,
            stopHookActive: output.stop_hook_active,
            permissionMode: output.permission_mode,
            injectPrompt,
          }
        }
      } catch (error) {
        if (!(error instanceof SyntaxError)) {
          throw error
        }
      }
    }
  }

  return { block: false }
}
