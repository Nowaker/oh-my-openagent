import { isRecord } from "@oh-my-opencode/utils"
import { pauseAction, type PauseAction } from "./child-resubmission-contract"
import type { BackgroundTask } from "./types"

/** The `source.client` of a start Vibeterm queued for a working-session slot. */
const START_QUEUE = "vibeterm.start-queue"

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

function header(task: BackgroundTask, title: string): string {
  return `<system-reminder>
[${title}]
**ID:** \`${task.id}\`
**Description:** ${task.description}${task.sessionId ? `\n**Session:** \`${task.sessionId}\`` : ""}`
}

const RESUBMIT = "call background_output with this task ID and resubmit: { provider, model, variant? }. This keeps the same agent, child and task."
const RELAUNCH = "cancel it with background_cancel and relaunch it."

function pausedEnding(pause: ChildPause, afterResubmission: boolean): string {
  switch (pause.action) {
    case "park":
      // A linked turn refused again keeps its claimed handoff, which no unpause can send.
      return afterResubmission
        ? `Its resubmitted route refused it as well, and it does not unpause on its own. To continue it for a route other than ${pause.route ?? "the one that refused it"}, ${RESUBMIT} If that is refused, ${RELAUNCH}`
        : `It unpauses on its own once that pool can route again. To move it to a different route now, ${RESUBMIT}`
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

export function childPausedNotice(task: BackgroundTask, pause: ChildPause, afterResubmission = false): string {
  const ends = pausedEnding(pause, afterResubmission)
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
