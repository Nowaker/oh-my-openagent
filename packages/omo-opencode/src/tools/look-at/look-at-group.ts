import type { PluginInput } from "@opencode-ai/plugin"
import type { ToolContext } from "@opencode-ai/plugin/tool"
import type { BackgroundManager } from "../../features/background-agent"
import { log } from "../../shared"
import { modelName } from "../../shared/answer-model"
import { getSessionTools } from "../../shared/session-tools-store"
import { resolveParentContext } from "../delegate-task/parent-context-resolver"
import { MULTIMODAL_LOOKER_AGENT } from "./constants"
import { type LookAtFilePart, type LookAtInputPart, type LookAtTextPart, withFileContents } from "./look-at-input-preparer"
import type { NamedLooker } from "./look-at-models"
import { buildLookAtPrompt } from "./look-at-prompt"
import { placeLooker } from "./look-at-session-runner"

type LookGroupInput = {
  readonly ctx: PluginInput
  readonly toolContext: ToolContext
  readonly manager: BackgroundManager
  readonly goal: string
  readonly inputParts: readonly LookAtInputPart[]
  readonly lookers: readonly NamedLooker[]
  /** What the call named besides, and why it cannot be asked. */
  readonly missing: readonly string[]
  /** When the call came; every time limit counts from then. */
  readonly startedAt: number
  readonly timeoutMs: number
}

type Look = { readonly asked: string; readonly note?: string } & ({ readonly id: string } | { readonly failure: string })

/**
 * Several models look at the same files with the same goal, each as a background task of one group, so the caller gets
 * one notice with every report once the last of them has ended. The time limit counts from the call, so that notice always comes: also when a look waits for its turn, or its
 * session is never created.
 */
export async function launchLookGroup(input: LookGroupInput): Promise<string> {
  const { ctx, toolContext, manager, goal, lookers, startedAt, timeoutMs } = input
  const of = lookers.length + input.missing.length
  // Shared by every look of the call, so one that cannot be started is named in the notice too.
  const missing = [...input.missing]
  const files = input.inputParts.filter((part): part is LookAtFilePart => part.type === "file")
  const texts = input.inputParts.filter((part): part is LookAtTextPart => part.type === "text")
  const prompt = [buildLookAtPrompt(goal, files), ...texts.map(({ text }) => text)].join("\n\n")
  const fileParts = withFileContents(files).flatMap((part) => (part.type === "file" ? [part] : []))
  const parent = await resolveParentContext(toolContext, ctx.client)

  const groupId = `grp_${crypto.randomUUID().slice(0, 8)}`
  manager.registerTaskGroup(groupId, { size: lookers.length, parentSessionId: toolContext.sessionID })
  const launch = async (looker: NamedLooker): Promise<Look> => {
    const { model, note, followedFrom } = await placeLooker(ctx, toolContext, looker)
    const asked = modelName(model)
    try {
      toolContext.abort.throwIfAborted()
      const task = await manager.launch({
        description: `look_at: ${goal.substring(0, 50)} [${model.providerID}/${model.modelID}]`,
        prompt,
        fileParts,
        agent: MULTIMODAL_LOOKER_AGENT,
        model,
        followedFrom,
        keepModel: looker.exact,
        providerPin: looker.provider,
        parentSessionId: toolContext.sessionID,
        parentMessageId: toolContext.messageID,
        parentAgent: parent.agent,
        parentModel: parent.model,
        parentTools: getSessionTools(toolContext.sessionID),
        // The group's one notice always wakes, whatever else of the caller still runs.
        wake: "each",
        groupId,
        analysis: { asked, of, missing },
      })
      stopAt(manager, task.id, startedAt, timeoutMs)
      return { asked, note, id: task.id }
    } catch (error) {
      log("[look_at] Could not start a look", { asked, error: String(error) })
      const failure = error instanceof Error ? error.message : String(error)
      missing.push(`${asked}: ${failure}`)
      return { asked, note, failure }
    }
  }
  const looks = await Promise.all(lookers.map(launch))
  const started = looks.flatMap((look) => ("id" in look ? [look] : []))
  if (toolContext.abort.aborted) {
    // The person stopped the call itself: nobody was told of its looks, so nobody waits for them.
    manager.settleTaskGroupSize(groupId, 0)
    await Promise.all(started.map(({ id }) => manager.cancelTask(id, { source: "look_at", reason: "The call was stopped", skipNotification: true })))
    return "Error: look_at was stopped before its models looked."
  }
  manager.settleTaskGroupSize(groupId, started.length)
  return launchReport(looks, of, timeoutMs)
}

function stopAt(manager: BackgroundManager, taskId: string, startedAt: number, timeoutMs: number): void {
  const runId = manager.getTask(taskId)?.runId
  const timer = setTimeout(() => {
    const task = manager.getTask(taskId)
    if (!task || task.runId !== runId) return
    const paused = task.pausedAt !== undefined && task.pauseReason ? ` It was paused: ${task.pauseReason}` : ""
    const ended = task.sessionId ? "and its session was asked to stop" : "before its session had started"
    const reason = `timed out after ${timeoutMs / 1000} seconds (look_at.timeout_seconds), ${ended}.${paused}`
    manager.cancelTask(taskId, { source: "look_at timeout", reason, timedOut: true }).catch((error: unknown) => {
      log("[look_at] Could not stop a look that ran out of time", { taskId, error: String(error) })
    })
  }, Math.max(0, startedAt + timeoutMs - Date.now()))
  timer.unref?.()
}

function launchReport(looks: readonly Look[], of: number, timeoutMs: number): string {
  const line = (look: Look) => `- ${look.asked}: ${"id" in look ? `\`${look.id}\`` : `not started: ${look.failure}`}${look.note ? ` (${look.note})` : ""}`
  const list = looks.map(line).join("\n")
  const started = looks.filter((look) => "id" in look).length
  if (started === 0) return `Error: no model could be asked.\n${list}\nOne model alone is asked in the call itself: pass 'provider', or 'models' with one entry.`
  return `${started} of ${of} models are looking in the background.\n${list}\n\nOne message with every report comes after the last of them, at most ${timeoutMs / 1000} seconds after this call. Do not poll; go on with other work or end your turn.`
}
