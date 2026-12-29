import type { PluginInput } from "@opencode-ai/plugin"
import type { PluginConfig } from "./types"
import type { ContextCollector } from "../../features/context-injector"
import { createChatMessageHandler } from "./handlers/chat-message-handler"
import { createPreCompactHandler } from "./handlers/pre-compact-handler"
import { createSessionEventHandler, disposeSessionEventHandler } from "./handlers/session-event-handler"
import { createToolExecuteAfterHandler } from "./handlers/tool-execute-after-handler"
import { createToolExecuteBeforeHandler } from "./handlers/tool-execute-before-handler"
import { TranscriptRecording } from "./transcript-recording"

export function createClaudeCodeHooksHook(
  ctx: PluginInput,
  config: PluginConfig = {},
  contextCollector?: ContextCollector,
) {
  const recording = new TranscriptRecording(config, ctx.directory)
  const event = createSessionEventHandler(ctx, config, contextCollector, recording)
  return {
    releaseSession: event.releaseSession,
    "experimental.session.compacting": createPreCompactHandler(ctx, config, recording),
    "chat.message": createChatMessageHandler(ctx, config, contextCollector, recording),
    "tool.execute.before": createToolExecuteBeforeHandler(ctx, config, recording),
    "tool.execute.after": createToolExecuteAfterHandler(ctx, config, recording),
    event,
    dispose: (): void => {
      recording.reset()
      disposeSessionEventHandler(contextCollector)
    },
  }
}
