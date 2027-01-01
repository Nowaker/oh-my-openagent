import { formatBackgroundNotice, type NoticeField } from "@oh-my-opencode/utils/background-notice"
import { isRecord } from "@oh-my-opencode/utils"
import { log } from "../../shared/logger"
import { LOANER_TIER_UNAVAILABLE, pauseAction, pauseHolder, relaunchInstead, type PauseAction, type PauseHolder } from "./child-resubmission-contract"
import type { OpencodeClient } from "./constants"
import { isActiveSessionStatus } from "./session-status-classifier"
import type { BackgroundTask } from "./types"

/** The `source.client` of a start Vibeterm queued for a working-session slot. */
const START_QUEUE = "vibeterm.start-queue"

/** The `source.client` of the pause Vibeterm takes to repeat a step that Claude's safety filter refused. */
const REFUSED_STEP = "vibeterm-cyber-escalation"
/** How long that pause can last: two minutes for a step in flight, and room for a slow machine. An older one is stuck. */
const REFUSED_STEP_MS = 5 * 60_000

/** The `source.client` of a child that waits to try its failed step again. Every try that fails is a pause of its own. */
const STEP_FAILED = "step_failed"
/** How long a child's step may keep failing before its parent hears of it: shorter ones end by themselves. */
export const FAILED_STEP_QUIET_MS = 15 * 60_000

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
  /** Who holds an ordinary pause (`action` "other"), as the resubmit refusal reads it. */
  readonly holder?: PauseHolder
  readonly reason?: string
  readonly route?: string
  /** Set by Vibeterm for as long as it takes to repeat a refused step, and lifted by it. */
  readonly passing?: true
  /** Set while the child waits to try a failed step again; `resumeAt` is when, and absent while it waits for something else. */
  readonly failedStep?: { readonly resumeAt?: number }
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined)

/** `parentSessionID` is the child's parent, which tells its own pause from one a transfer or a program set. */
export function readChildPause(status: unknown, parentSessionID?: string): ChildPause | undefined {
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
  const root = text(pause.root)
  const holder = action === "other" ? pauseHolder({ root, source: { kind: text(source.kind), sessionID: text(source.sessionID), client } }, parentSessionID) : undefined
  const tool = text(source.tool)
  const setter = text(source.sessionID)
  const failedStep = source.kind === "api" && client === STEP_FAILED
    ? { failedStep: typeof pause.resumeAt === "number" ? { resumeAt: pause.resumeAt } : {} }
    : {}
  const by = client === STEP_FAILED
    ? "opencode, whose last step in it failed"
    : action === "park"
    ? client === LOANER_TIER_UNAVAILABLE
      ? `Meridian, whose loaner tier has no account for ${route ?? "its model"} right now`
      : `Meridian, which has no account that can serve ${route ?? "its model"}`
    : action !== "other"
      ? "opencode, which recovered an interrupted resubmission"
      : client === START_QUEUE
        ? "Vibeterm's start queue"
        : holder === "person"
          ? `a person${root ? `, on session ${root} above it` : ""}`
          : holder === "parent"
            ? `your session${tool ? ` (${tool})` : ""}`
            : `${tool ? `the ${tool} tool` : source.kind === "tool" ? "a tool" : "an API call"}${client ? ` (${client})` : ""}${root ? ` on session ${root} above it` : ""}${setter ? `, called from session ${setter}` : "; who set it is not recorded"}`
  const reason = text(pause.reason)
  return {
    at,
    state: pause.state === "pending" ? "pending" : "paused",
    by,
    action,
    ...(holder ? { holder } : {}),
    ...(reason ? { reason } : {}),
    ...(route ? { route } : {}),
    ...(client === REFUSED_STEP && root === undefined ? { passing: true as const } : {}),
    ...failedStep,
  }
}

/** Whether a pause ends by itself in a moment, so that the child's parent need not hear of it. */
export function isPassingPause(pause: ChildPause, now = Date.now()): boolean {
  return pause.passing === true && now - pause.at < REFUSED_STEP_MS
}

/** Whether nothing ends a pause: its input may already have run, or can no longer be sent as it was. */
export function isFinalPause(pause: ChildPause): boolean {
  return pause.action === "relaunch-outcome-unknown" || pause.action === "relaunch"
}

/** The pause that holds a child now; none for one that is still finishing the step it will pause after. */
export function readHoldingPause(status: unknown, parentSessionID?: string): ChildPause | undefined {
  const pause = readChildPause(status, parentSessionID)
  if (pause?.state !== "pending") return pause
  return isRecord(status) && typeof status.type === "string" && isActiveSessionStatus(status.type) ? undefined : pause
}

/**
 * The clock of a foreground wait on a child. It stands still while the child is in a pause that can still end, so a long
 * pause leaves the wait its time. A final pause does not stop it, or the wait would never end.
 */
export function startChildWaitClock() {
  const startedAt = Date.now()
  let pausedMs = 0
  let pausedSince: number | undefined
  let pause: ChildPause | undefined
  let pauseFirstSeen = 0
  return {
    /** Takes the pause each poll read, or none. */
    observe(seen: ChildPause | undefined): void {
      if (pausedSince !== undefined || seen !== undefined) {
        const now = Date.now()
        if (pausedSince !== undefined) pausedMs += now - pausedSince
        pausedSince = seen && !isFinalPause(seen) ? now : undefined
        // Another pause that began between two polls starts anew.
        if (seen?.at !== pause?.at) pauseFirstSeen = now
      }
      pause = seen
    },
    elapsedMs(): number {
      const now = Date.now()
      return (pausedSince ?? now) - startedAt - pausedMs
    },
    /** How long the child has been in the pause it is in now, since a poll first read it; 0 for none and for a final one. */
    pausedForMs: (): number => (pausedSince === undefined ? 0 : pausedSince - pauseFirstSeen),
    /** The pause the last poll read. */
    pause: (): ChildPause | undefined => pause,
  }
}

/** What a foreground wait that ran out of time adds when the child was paused then; empty when it was not. */
export function pausedAtTimeout(sessionID: string, pause: ChildPause | undefined): string {
  return pause ? ` The child ${sessionID} is paused. Paused by: ${pause.by}.${pause.reason ? ` Reason: ${pause.reason}` : ""}` : ""
}

/**
 * Whether the engine can resubmit this parked child, or "replaced" when the park was lifted or another pause has taken its
 * place since it was read. Only the stored pause tells: `session.status()` drops the evidence, and a park on a later step of a turn never
 * has any, because an earlier step already ran.
 */
export async function readStoredPark(
  client: OpencodeClient,
  task: BackgroundTask,
  pause: ChildPause,
): Promise<"resubmittable" | "not-resubmittable" | "replaced"> {
  if (!task.sessionId) return "not-resubmittable"
  try {
    const response = await client.session.get({
      path: { id: task.sessionId },
      ...(task.cwd ? { query: { directory: task.cwd } } : {}),
      signal: AbortSignal.timeout(5000),
    })
    const session: unknown = response.data
    if (!isRecord(session)) return "not-resubmittable"
    const stored = isRecord(session.metadata) ? session.metadata.pause : undefined
    if (!isRecord(stored) || stored.at !== pause.at) return "replaced"
    return isRecord(stored.error) && isRecord(stored.error.resubmissionEvidence) ? "resubmittable" : "not-resubmittable"
  } catch (error) {
    log("[background-agent] Could not read a parked child's stored pause:", { sessionID: task.sessionId, error })
    return "not-resubmittable"
  }
}

/** A notice about a child that has not ended. */
export function childNotice(task: Pick<BackgroundTask, "id" | "description" | "sessionId">, status: string, fields: readonly NoticeField[], advice: string): string {
  return formatBackgroundNotice({
    call: "background_task", status, from: "none",
    fields: [["id", task.id], ["session", task.sessionId], ["task", task.description], ...fields], body: advice,
  })
}

const RESUBMIT = "call background_output with this task ID and resubmit: { provider, model, variant? }. This keeps the same agent, child and task."
const RELAUNCH = "cancel it with background_cancel and relaunch it."

function pausedEnding(taskID: string, pause: ChildPause, resubmittable: boolean): string {
  switch (pause.action) {
    case "park":
      // `resubmittable` is false too when the stored pause could not be read, so this does not say that it never will be.
      return resubmittable
        ? `It unpauses on its own once that pool can route again. To move it to a different route now, ${RESUBMIT}`
        : `This task can't be moved to another route right now. It unpauses on its own once that pool can route again. ${relaunchInstead(taskID)}`
    case "resubmit-recovery":
      // The engine refuses an exact resubmission on the route a never-dispatched recovery was already sent on.
      return `To continue it for a route other than ${pause.route ?? "the one it was sent on"}, ${RESUBMIT}`
    case "relaunch-outcome-unknown":
      return `Its last step may already have run, so it cannot be resubmitted or unpaused; ${RELAUNCH}`
    case "relaunch":
      return `It cannot be resubmitted; ${RELAUNCH}`
    case "other":
      if (pause.failedStep) {
        const { resumeAt } = pause.failedStep
        return `${resumeAt === undefined ? "It goes on once what its reason names is there." : `It tries the step again by itself, next at ${new Date(resumeAt).toISOString()}.`} Leave it waiting: a new task would most likely meet the same fault.`
      }
      if (pause.by === "Vibeterm's start queue") return "It starts on its own when a working-session slot opens."
      if (pause.holder === "person") return "A person's pause ends when that person lifts it; leave it to them."
      if (pause.holder === "parent") return "It stays paused until your session unpauses it."
      return "It stays paused until it is unpaused."
    default: {
      const unreachable: never = pause.action
      return unreachable
    }
  }
}

// Both notices name the time of their pause: a busy parent's queue drops a notice whose text it already holds, so without
// it a second pause would leave the parent with RESUMED as the last word.
export function childPausedNotice(
  task: BackgroundTask,
  pause: ChildPause,
  { resubmittable = false, answerReady = false }: { readonly resubmittable?: boolean; readonly answerReady?: boolean } = {},
): string {
  const ends = pausedEnding(task.id, pause, resubmittable)
  const answer = answerReady
    ? `It had finished its answer when it was paused. You can read it now with \`background_output(task_id="${task.id}", full_session=true, from_end=true, message_limit=5)\`; the task reports it as its result once the pause ends. `
    : ""
  return childNotice(task, "paused", [
    ["paused_at", new Date(pause.at).toISOString()], ["paused_by", pause.by], ["reason", pause.reason, 1000], ["refused_route", pause.route],
  ], `${answer}${ends} The task still counts as running and is not cancelled for inactivity while paused; you are told when it goes on.`)
}

/** Why a run ends whose child's pause is gone although nothing took its turn up again. */
export function notResumedError(pausedAt: number): string {
  return `The child's session was paused at ${new Date(pausedAt).toISOString()}. That pause is gone, but its turn did not go on: the session stayed idle, and nothing is waiting to run it. Should it go on after all, you still get its result.`
}

export function childResumedNotice(task: BackgroundTask, pausedAt: number): string {
  const minutes = Math.max(1, Math.round((Date.now() - pausedAt) / 60_000))
  return childNotice(task, "running again", [["paused_at", new Date(pausedAt).toISOString()], ["paused_for", `about ${minutes} min`]],
    "Its session was unpaused; its result arrives as usual.")
}
