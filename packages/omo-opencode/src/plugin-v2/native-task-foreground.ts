import { readNativeTaskMessages } from "./native-task-output"
import type { NativeTaskContext, NativeToolContext } from "./native-task-types"
import { NativeTaskError, readNativeTaskMetadata } from "./native-task-types"
import { waitForNativeTask } from "./native-task-wait"

/**
 * Waits for a foreground child on an engine that runs every subagent in the background, and returns its answer.
 * Undefined means the child is still running after `handoffMs`; without a handoff the wait has no deadline.
 */
export async function foregroundNativeAnswer(
  ctx: NativeTaskContext,
  input: {
    readonly sessionID: string
    readonly context: NativeToolContext
    readonly handoffMs?: number
  },
): Promise<string | undefined> {
  const { sessionID, context } = input
  try {
    if (input.handoffMs === undefined) await ctx.session.wait({ sessionID }, { signal: context.signal })
    else if (await waitForNativeTask(ctx, { sessionID, context, timeout: input.handoffMs })) return undefined
  } catch (error) {
    // The caller was interrupted: a foreground child doesn't outlive the call that waits for it.
    if (context.signal.aborted) await ctx.session.cancelChild?.({ parentID: context.sessionID, sessionID })
    throw error
  }
  const child = await ctx.session.get({ sessionID })
  const { outcome } = child
  if (outcome === undefined) return undefined
  if (outcome === "interrupted")
    throw new NativeTaskError("native-child-cancelled", `Subagent cancelled (sessionID: ${sessionID})`)
  const boundary = readNativeTaskMetadata(child, context.sessionID).ownMessagesSince
  const latest = (await readNativeTaskMessages(ctx, sessionID, boundary)).findLast(
    (message) => message.type === "assistant",
  )
  if (outcome === "failed")
    throw new NativeTaskError(
      "native-child-failed",
      `Subagent failed (sessionID: ${sessionID}): ${latest?.error?.message ?? "unknown error"}`,
    )
  const text = latest?.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
  return text || "Subagent completed without a text response."
}
