import { tool, type ToolDefinition } from "@opencode-ai/plugin"
import type { BackgroundManager, BackgroundTask } from "../../features/background-agent"
import type { MonitorManager } from "../../features/monitor/types"
import type { BashBackgroundManager } from "../../features/bash-background"
import { publishToolMetadata } from "../../features/tool-metadata-store"
import type { BackgroundCancelArgs } from "./types"
import type { BackgroundCancelClient } from "./clients"
import { BACKGROUND_CANCEL_DESCRIPTION } from "./constants"

/**
 * One entry of the tool metadata's `cancelledTasks`, which other programs read instead of the answer's text. `sessionId` is
 * missing for a task that never got a session. A continuation still waiting to start has the one it would have continued.
 */
type CancelledTask = { backgroundTaskId: string; sessionId?: string; statusBefore: BackgroundTask["status"] }

/** Stops one monitor, or explains why it is not running; undefined when no monitor has that id. */
async function cancelMonitor(monitorManager: MonitorManager | undefined, id: string): Promise<string | undefined> {
  const record = monitorManager?.get(id)
  if (!monitorManager || !record) return undefined
  if (record.status !== "running" && record.status !== "starting") {
    return `[ERROR] Cannot stop monitor: current status is "${record.status}".`
  }
  await monitorManager.stop(id)
  return `Monitor stopped

Monitor ID: ${record.id}
Description: ${record.label}
Events delivered: ${record.eventsDelivered}${record.outputFile ? `\nOutput file: ${record.outputFile}` : ""}`
}

/** Stops one background bash command, or a call that moved there; undefined when the id is neither in this session. */
async function cancelBashCommand(
  bashManager: BashBackgroundManager | undefined,
  id: string,
  sessionID: string,
): Promise<string | undefined> {
  if (!bashManager || !/^(bash|job)_/.test(id)) return undefined
  const record = bashManager.get(id)
  if (record && record.sessionID !== sessionID) return undefined
  if (!(await bashManager.stop(id, sessionID))) return `[ERROR] OpenCode did not confirm stopping ${id}.`
  if (id.startsWith("job_"))
    return `Background call told to stop. It may have done part of its work: check before repeating it.

Call ID: ${id}${record ? `\nTool: ${record.tool}\nAsked: ${record.command}` : ""}`
  return `Background command stopped

Command ID: ${id}${record ? `\nCommand: ${record.command}\nOutput file: ${record.outputPath}` : ""}`
}

const CHILD_NOT_STOPPED = {
  open: "The child has not stopped yet, so its abort is being repeated a few times. It takes up a concurrency slot until it stops or the last try has failed; after that it may still run.",
  "given up": "The child has not stopped: every abort failed and none is tried any more. It may still run; its concurrency slot is free again.",
}

export function createBackgroundCancel(
  manager: BackgroundManager,
  _client: BackgroundCancelClient,
  monitorManager?: MonitorManager,
  bashManager?: BashBackgroundManager,
): ToolDefinition {
  return tool({
    description: BACKGROUND_CANCEL_DESCRIPTION,
    args: {
      taskId: tool.schema
        .string()
        .optional()
        .describe("Task, monitor, background bash command or moved tool call ID to stop (required if all=false)"),
      all: tool.schema
        .boolean()
        .optional()
        .describe(
          "Stop all running background tasks, monitors and background bash commands of this session (default: false)",
        ),
    },
    async execute(args: BackgroundCancelArgs, toolContext) {
      const stoppedCommands: string[] = []
      const cancelledTasks: CancelledTask[] = []
      const cancelTask = async (task: BackgroundTask): Promise<boolean> => {
        // Cancelling changes the task itself, so what it was is read first.
        const { id, sessionId, status } = task
        const recorded = cancelledTasks.length
        try {
          return await manager.cancelTask(id, {
            source: "background_cancel",
            abortSession: status === "running",
            skipNotification: true,
            onCancelled: () => {
              cancelledTasks.push({ backgroundTaskId: id, ...(sessionId && { sessionId }), statusBefore: status })
            },
          })
        } finally {
          // After every cancel: OpenCode takes no more metadata from a call that was aborted meanwhile.
          if (cancelledTasks.length > recorded)
            await publishToolMetadata(toolContext, { metadata: { cancelledTasks: [...cancelledTasks] } })
        }
      }
      const bashStopReceipt = () =>
        stoppedCommands.length > 0
          ? `Stopped ${stoppedCommands.length} background command(s): ${stoppedCommands.map((id) => `\`${id}\``).join(", ")}\n\n`
          : ""
      try {
        const cancelAll = args.all === true

        if (cancelAll) {
          const tasks = manager.getAllDescendantTasks(toolContext.sessionID)
          const cancellableTasks = tasks.filter(
            (t: { status: string }) => t.status === "running" || t.status === "pending",
          )
          const runningMonitors = (monitorManager?.list(toolContext.sessionID) ?? []).filter(
            (record) => record.status === "running" || record.status === "starting",
          )
          for (const record of runningMonitors) {
            await monitorManager?.stop(record.id)
          }
          for (const record of bashManager?.list(toolContext.sessionID) ?? []) {
            if (await bashManager?.stop(record.id, toolContext.sessionID)) stoppedCommands.push(record.id)
          }
          const monitorsLine = [
            runningMonitors.length > 0
              ? `Stopped ${runningMonitors.length} monitor(s): ${runningMonitors.map((record) => `\`${record.id}\``).join(", ")}\n\n`
              : "",
            bashStopReceipt(),
          ].join("")

          if (cancellableTasks.length === 0) {
            return monitorsLine ? monitorsLine.trimEnd() : `No running or pending background tasks to cancel.`
          }

          const cancelledInfo: Array<{ id: string; description: string; status: string; sessionID?: string }> = []
          const notStopped: string[] = []

          for (const task of cancellableTasks) {
            // A cancel that can no longer be recorded would look like one that never happened.
            if (toolContext.abort?.aborted) break
            const originalStatus = task.status
            if (!(await cancelTask(task))) continue
            cancelledInfo.push({
              id: task.id,
              description: task.description,
              status: originalStatus === "pending" ? "pending" : "running",
              sessionID: task.sessionId,
            })
            if (task.childAbort) notStopped.push(`\n\`${task.id}\`: ${CHILD_NOT_STOPPED[task.childAbort]}\n`)
          }

          const tableRows = cancelledInfo
            .map(
              (t) =>
                `| \`${t.id}\` | ${t.description} | ${t.status} | ${t.sessionID ? `\`${t.sessionID}\`` : "(not started)"} |`,
            )
            .join("\n")

          const resumableTasks = cancelledInfo.filter((t) => t.sessionID)
          const resumeSection =
            resumableTasks.length > 0
              ? `\n## Continue Instructions

To continue a cancelled task, use:
\`\`\`
task(task_id="<task_id>", prompt="Continue: <your follow-up>")
\`\`\`

Continuable sessions:
${resumableTasks.map((t) => `- \`${t.sessionID}\` (${t.description})`).join("\n")}`
              : ""

          return `${monitorsLine}Cancelled ${cancelledInfo.length} background task(s):

| Task ID | Description | Status | Session ID |
|---------|-------------|--------|------------|
${tableRows}
${notStopped.join("")}${resumeSection}`
        }

        const taskId = args.taskId
        if (!taskId) {
          return `[ERROR] Invalid arguments: Either provide a taskId or set all=true to cancel all running tasks.`
        }

        const task = manager.getTask(taskId)
        if (!task) {
          const monitorResult = await cancelMonitor(monitorManager, taskId)
          if (monitorResult) return monitorResult
          const bashResult = await cancelBashCommand(bashManager, taskId, toolContext.sessionID)
          return bashResult ?? `[ERROR] Task not found: ${taskId}`
        }

        if (task.status !== "running" && task.status !== "pending") {
          return `[ERROR] Cannot cancel task: current status is "${task.status}".
Only running or pending tasks can be cancelled.`
        }

        const statusBefore = task.status
        if (!(await cancelTask(task))) {
          return `[ERROR] Failed to cancel task: ${task.id}`
        }

        if (statusBefore === "pending") {
          return `Pending task cancelled successfully

Task ID: ${task.id}
Description: ${task.description}
Status: ${task.status}`
        }

        return `Task cancelled successfully

Task ID: ${task.id}
Description: ${task.description}
Session ID: ${task.sessionId}
Status: ${task.status}${task.childAbort ? `\n\n${CHILD_NOT_STOPPED[task.childAbort]}` : ""}`
      } catch (error) {
        return `${bashStopReceipt()}[ERROR] Error cancelling task: ${error instanceof Error ? error.message : String(error)}`
      }
    },
  })
}
