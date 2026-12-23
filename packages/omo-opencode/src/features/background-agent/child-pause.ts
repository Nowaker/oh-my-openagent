import { isRecord } from "@oh-my-opencode/utils"
import { log } from "../../shared/logger"
import { pauseAction, type PauseAction } from "./child-resubmission-contract"
import type { OpencodeClient } from "./constants"
import type { BackgroundTask } from "./types"

/** The `source.client` of a start Vibeterm queued for a working-session slot. */
const START_QUEUE = "vibeterm.start-queue"

/** A task's error when an outcome-unknown recovery pause ends it without a reason of its own. */
export const OUTCOME_UNKNOWN_ERROR =
  "The child's last step may already have run, so it was not sent again and cannot be resubmitted. Relaunch it if the work is still needed."
/** A task's error when a recovery pause whose input can no longer be sent ends it without a reason of its own. */
export const UNSENDABLE_ERROR =
  "The child's recovered input can no longer be sent as it was, so it cannot be resubmitted or unpaused. Relaunch it if the work is still needed."

/** A child's pause, read from the fork's `session.status()` entry (`paused`: the session's pause record). */
export type ChildPause = {
  readonly at: number
  readonly state: "pending" | "paused"
  readonly by: string
  readonly action: PauseAction
  readonly reason?: string
  readonly route?: string
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined)

export function readChildPause(status: unknown): ChildPause | undefined {
  if (!isRecord(status) || !isRecord(status.paused)) return undefined
  const pause = status.paused
  const at = pause.at
  if (typeof at !== "number") return undefined
  const source = isRecord(pause.source) ? pause.source : {}
  const client = text(source.client)
  const model = isRecord(pause.error) && isRecord(pause.error.model) ? pause.error.model : undefined
  const route = model && text(model.providerID) && text(model.modelID) ? `${model.providerID}/${model.modelID}` : undefined
  const evidence = isRecord(pause.error) && isRecord(pause.error.resubmissionEvidence) ? pause.error.resubmissionEvidence : undefined
  const action = pauseAction({ client, evidenceKind: text(evidence?.kind), recovery: text(pause.recovery), carriesRefusal: isRecord(pause.error) })
  const by = action === "park"
    ? `Meridian, which has no account that can serve ${route ?? "its model"}`
    : action !== "other"
      ? "opencode, which recovered an interrupted resubmission"
      : client === START_QUEUE
        ? "Vibeterm's start queue"
        : source.kind === "tool"
          ? `session ${text(source.sessionID) ?? "(unknown)"}${text(source.tool) ? ` (${text(source.tool)})` : ""}`
          : source.kind === "tui"
            ? "the user"
            : `the API${client ? ` (${client})` : ""}`
  const reason = text(pause.reason)
  return {
    at,
    state: pause.state === "pending" ? "pending" : "paused",
    by,
    action,
    ...(reason ? { reason } : {}),
    ...(route ? { route } : {}),
  }
}

/**
 * Whether the engine can resubmit this parked child. Only the stored pause tells: `session.status()` drops the evidence,
 * and a park on a later step of a turn never has any, because an earlier step already ran.
 */
export async function parkIsResubmittable(client: OpencodeClient, task: BackgroundTask, pause: ChildPause): Promise<boolean> {
  if (!task.sessionId) return false
  try {
    const response = await client.session.get({
      path: { id: task.sessionId },
      ...(task.cwd ? { query: { directory: task.cwd } } : {}),
      signal: AbortSignal.timeout(5000),
    })
    const session: unknown = response.data
    const stored = isRecord(session) && isRecord(session.metadata) ? session.metadata.pause : undefined
    return isRecord(stored) && stored.at === pause.at && isRecord(stored.error) && isRecord(stored.error.resubmissionEvidence)
  } catch (error) {
    log("[background-agent] Could not read a parked child's stored pause:", { sessionID: task.sessionId, error })
    return false
  }
}

function header(task: BackgroundTask, title: string): string {
  return `<system-reminder>
[${title}]
**ID:** \`${task.id}\`
**Description:** ${task.description}${task.sessionId ? `\n**Session:** \`${task.sessionId}\`` : ""}`
}

const RESUBMIT = "call background_output with this task ID and resubmit: { provider, model, variant? }. This keeps the same agent, child and task."
const RELAUNCH = "cancel it with background_cancel and relaunch it."

function pausedEnding(pause: ChildPause, resubmittable: boolean): string {
  switch (pause.action) {
    case "park":
      return `It unpauses on its own once that pool can route again.${resubmittable ? ` To move it to a different route now, ${RESUBMIT}` : ""}`
    case "resubmit-recovery":
      // The engine refuses an exact resubmission on the route a never-dispatched recovery was already sent on.
      return `To continue it for a route other than ${pause.route ?? "the one it was sent on"}, ${RESUBMIT}`
    case "relaunch-outcome-unknown":
      return `Its last step may already have run, so it cannot be resubmitted or unpaused; ${RELAUNCH}`
    case "relaunch":
      return `It cannot be resubmitted; ${RELAUNCH}`
    case "other":
      return pause.by === "Vibeterm's start queue" ? "It starts on its own when a working-session slot opens." : "It stays paused until it is unpaused."
    default: {
      const unreachable: never = pause.action
      return unreachable
    }
  }
}

export function childPausedNotice(task: BackgroundTask, pause: ChildPause, resubmittable = false): string {
  const ends = pausedEnding(pause, resubmittable)
  return `${header(task, "BACKGROUND TASK PAUSED")}
- Paused by: ${pause.by}${pause.reason ? `\n- Reason: ${pause.reason}` : ""}${pause.route ? `\n- Refused route: \`${pause.route}\`` : ""}

${ends} The task is still running and is not cancelled for inactivity while paused; you get [BACKGROUND TASK RESUMED] when it continues.
</system-reminder>`
}

export function childResumedNotice(task: BackgroundTask, pausedForMs: number): string {
  const minutes = Math.max(1, Math.round(pausedForMs / 60_000))
  return `${header(task, "BACKGROUND TASK RESUMED")}

Its session was unpaused after about ${minutes} min and the task is running again; its result arrives as usual.
</system-reminder>`
}
