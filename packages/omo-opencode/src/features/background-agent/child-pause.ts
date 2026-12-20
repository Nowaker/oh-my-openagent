import { isRecord } from "@oh-my-opencode/utils"
import { noticeAtLine } from "./parent-wake-run-notice"
import type { BackgroundTask } from "./types"

/** The `source.client` opencode's park writes when Meridian has no account that can serve the step. */
const NO_ROUTABLE_ACCOUNT = "no_routable_account"
/** The `source.client` of a start Vibeterm queued for a working-session slot. */
const START_QUEUE = "vibeterm.start-queue"

/** A child's pause, read from the fork's `session.status()` entry (`paused`: the session's pause record). */
export type ChildPause = {
  readonly at: number
  readonly state: "pending" | "paused"
  readonly by: string
  readonly park: boolean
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
  const park = client === NO_ROUTABLE_ACCOUNT
  const by = park
    ? `Meridian, which has no account that can serve ${route ?? "its model"}`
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
    park,
    ...(reason ? { reason } : {}),
    ...(route ? { route } : {}),
  }
}

// The time line makes each transition its own receipt: two pauses for the same reason are two notices.
function header(task: BackgroundTask, title: string, at: number): string {
  return `<system-reminder>
[${title}]
${noticeAtLine(at)}
**ID:** \`${task.id}\`
**Description:** ${task.description}${task.sessionId ? `\n**Session:** \`${task.sessionId}\`` : ""}`
}

export function childPausedNotice(task: BackgroundTask, pause: ChildPause): string {
  const ends = pause.park
    ? "It unpauses on its own once that pool can route again. To move it now, cancel it and launch it again on another model or category."
    : pause.by === "Vibeterm's start queue"
      ? "It starts on its own when a working-session slot opens."
      : "It stays paused until it is unpaused."
  return `${header(task, "BACKGROUND TASK PAUSED", pause.at)}
- Paused by: ${pause.by}${pause.reason ? `\n- Reason: ${pause.reason}` : ""}${pause.route ? `\n- Refused route: \`${pause.route}\`` : ""}

${ends} The task is still running and is not cancelled for inactivity while paused; you get [BACKGROUND TASK RESUMED] when it continues.
</system-reminder>`
}

export function childResumedNotice(task: BackgroundTask, pausedForMs: number, at: number): string {
  const minutes = Math.max(1, Math.round(pausedForMs / 60_000))
  return `${header(task, "BACKGROUND TASK RESUMED", at)}

Its session was unpaused after about ${minutes} min and the task is running again; its result arrives as usual.
</system-reminder>`
}
