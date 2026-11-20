import { tool, type ToolDefinition } from "@opencode-ai/plugin"
import type { BackgroundManager } from "../../features/background-agent"
import type { MonitorManager } from "../../features/monitor/types"
import type { BashBackgroundManager } from "../../features/bash-background"
import type { BackgroundCancelArgs } from "./types"
import type { BackgroundCancelClient } from "./clients"
import { BACKGROUND_CANCEL_DESCRIPTION } from "./constants"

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

/** Stops one background bash command; undefined when the id is not a bash command of this session. */
async function cancelBashCommand(
  bashManager: BashBackgroundManager | undefined,
  id: string,
  sessionID: string,
): Promise<string | undefined> {
  if (!bashManager || !id.startsWith("bash_")) return undefined
  const record = bashManager.get(id)
  if (record && record.sessionID !== sessionID) return undefined
  if (!(await bashManager.stop(id))) return `[ERROR] Cannot stop ${id}: it is not running.`
  return `Background command stopped

Command ID: ${id}${record ? `\nCommand: ${record.command}\nOutput file: ${record.outputPath}` : ""}`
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
        .describe("Task, monitor or background bash command ID to stop (required if all=false)"),
      interrupt: tool.schema
        .boolean()
        .optional()
        .describe("Stop only the current turn of one owned running child. Not valid with all, a monitor, or a bash job."),
      all: tool.schema
        .boolean()
        .optional()
        .describe(
          "Stop all running background tasks, monitors and background bash commands of this session (default: false)",
        ),
    },
    async execute(args: BackgroundCancelArgs, toolContext) {
      try {
        const cancelAll = args.all === true

        if (args.interrupt === true) {
          if (cancelAll || !args.taskId) return "[ERROR] interrupt=true requires one owned running background task ID."
          const task = await manager.interruptChildRun(args.taskId, toolContext.sessionID)
          return `Child turn interrupted. Task ${task.id} is ${task.status}; no completion notice was sent.\nRedirect it with task(task_id="${task.sessionId}", prompt="...").`
        }

        if (cancelAll) {
          const tasks = manager.getAllDescendantTasks(toolContext.sessionID)
          const cancellableTasks = tasks.filter(
            (t) => t.status === "running" || t.status === "pending" || t.status === "awaiting-followup",
          )
          const runningMonitors = (monitorManager?.list(toolContext.sessionID) ?? []).filter(
            (record) => record.status === "running" || record.status === "starting",
          )
          for (const record of runningMonitors) {
            await monitorManager?.stop(record.id)
          }
          const stoppedCommands: string[] = []
          for (const record of bashManager?.list(toolContext.sessionID) ?? []) {
            if (await bashManager?.stop(record.id)) stoppedCommands.push(record.id)
          }
          const monitorsLine = [
            runningMonitors.length > 0
              ? `Stopped ${runningMonitors.length} monitor(s): ${runningMonitors.map((record) => `\`${record.id}\``).join(", ")}\n\n`
              : "",
            stoppedCommands.length > 0
              ? `Stopped ${stoppedCommands.length} background command(s): ${stoppedCommands.map((id) => `\`${id}\``).join(", ")}\n\n`
              : "",
          ].join("")

          if (cancellableTasks.length === 0) {
            return monitorsLine ? monitorsLine.trimEnd() : `No running or pending background tasks to cancel.`
          }

          const cancelledInfo: Array<{ id: string; description: string; status: string; sessionID?: string }> = []

          for (const task of cancellableTasks) {
            const originalStatus = task.status
            const cancelled = await manager.cancelTask(task.id, {
              source: "background_cancel",
              abortSession: originalStatus === "running",
              skipNotification: true,
            })
            if (!cancelled) continue
            cancelledInfo.push({
              id: task.id,
              description: task.description,
              status: originalStatus,
              sessionID: task.sessionId,
            })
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
${resumeSection}`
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

        if (task.status !== "running" && task.status !== "pending" && task.status !== "awaiting-followup") {
          return `[ERROR] Cannot cancel task: current status is "${task.status}".
Only running, pending, or awaiting-followup tasks can be cancelled.`
        }

        const cancelled = await manager.cancelTask(task.id, {
          source: "background_cancel",
          abortSession: task.status === "running",
          skipNotification: true,
        })
        if (!cancelled) {
          return `[ERROR] Failed to cancel task: ${task.id}`
        }

        if (task.status === "pending") {
          return `Pending task cancelled successfully

Task ID: ${task.id}
Description: ${task.description}
Status: ${task.status}`
        }

        return `Task cancelled successfully

Task ID: ${task.id}
Description: ${task.description}
Session ID: ${task.sessionId}
Status: ${task.status}`
      } catch (error) {
        return `[ERROR] Error cancelling task: ${error instanceof Error ? error.message : String(error)}`
      }
    },
  })
}
