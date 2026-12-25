import { isRecord, log } from "../../shared"
import type { OpencodeClient } from "./opencode-client"
import type { BackgroundTask } from "./types"

/** Work in the opencode fork's `stage` that may stay silent for as long as it takes: a tool, or a wait for an answer. */
const SILENT_WORK = new Set(["tool.run", "permission.wait", "question.wait"])

/** Enough to get past prompts queued behind the running turn. */
const NEWEST_MESSAGES = 10

/** Whether the process running the child says it is in such work; undefined on an opencode that doesn't say. */
function stageShowsSilentWork(status: unknown): boolean | undefined {
  const stage = isRecord(status) && isRecord(status.stage) ? status.stage : undefined
  if (!stage) return undefined
  return [stage.path, stage.also]
    .flatMap((nodes): unknown[] => (Array.isArray(nodes) ? nodes : []))
    .some((node) => isRecord(node) && typeof node.name === "string" && SILENT_WORK.has(node.name))
}

/**
 * Whether the step the child is in has an unfinished tool call. A call of an earlier step doesn't count: a process that
 * died in the middle of a tool leaves it "running" for good.
 */
async function newestStepHasOpenTool(client: OpencodeClient, sessionID: string, directory?: string): Promise<boolean> {
  if (typeof client.session.messages !== "function") return false
  const { data, error } = await client.session.messages({
    path: { id: sessionID },
    query: { ...(directory ? { directory } : {}), limit: NEWEST_MESSAGES },
  })
  if (error || !data) throw new Error(`no messages: ${JSON.stringify(error)}`)
  const step = data.findLast(({ info }) => info.role === "assistant")
  return (
    step?.parts.some(
      (part) => part.type === "tool" && (part.state.status === "running" || part.state.status === "pending"),
    ) ?? false
  )
}

/**
 * Whether a busy child that has been silent for its whole time limit is at work after all. Its silence then counts from
 * now. True as well when that cannot be read: a child is only stopped on evidence.
 */
export async function isSilentChildAtWork(
  task: BackgroundTask,
  args: { client: OpencodeClient; sessionID: string; directory?: string; status: unknown },
): Promise<boolean> {
  try {
    const atWork =
      stageShowsSilentWork(args.status) ?? (await newestStepHasOpenTool(args.client, args.sessionID, args.directory))
    if (atWork) task.progress = { ...(task.progress ?? { toolCalls: 0 }), lastUpdate: new Date() }
    return atWork
  } catch (error) {
    log("[background-agent] Could not read whether a silent child runs a tool:", {
      taskId: task.id,
      sessionID: args.sessionID,
      error: String(error),
    })
    return true
  }
}
