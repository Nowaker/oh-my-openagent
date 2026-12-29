import type { PluginInput } from "@opencode-ai/plugin"
import { TranscriptRecording } from "../transcript-recording"
import { executePreCompactHooks, type PreCompactContext } from "../pre-compact"
import type { PluginConfig } from "../types"
import { isHookDisabled, log } from "../../../shared"

export function createPreCompactHandler(ctx: PluginInput, config: PluginConfig, recording = new TranscriptRecording(config, ctx.directory)) {
  return async (input: { sessionID: string }, output: { context: string[] }): Promise<void> => {
    if (isHookDisabled(config, "PreCompact")) {
      return
    }

    const { claudeConfig, extendedConfig } = await recording.loadHookConfigs()

    const preCompactCtx: PreCompactContext = {
      sessionId: input.sessionID,
      cwd: ctx.directory,
    }

    const result = await executePreCompactHooks(preCompactCtx, claudeConfig, extendedConfig)

    if (result.context.length > 0) {
      log("PreCompact hooks injecting context", {
        sessionID: input.sessionID,
        contextCount: result.context.length,
        hookName: result.hookName,
        elapsedMs: result.elapsedMs,
      })
      output.context.push(...result.context)
    }
  }
}
