import { z } from "zod"
import { MODEL_PROVIDERS } from "../../config/schema/provider-models"

export type ResubmitSelection = { readonly provider: string; readonly model: string; readonly variant?: string }

/** The `source.client` of a park for an empty loaner tier: other accounts may still serve the model. */
export const LOANER_TIER_UNAVAILABLE = "loaner_tier_unavailable"
/** The `source.client` of opencode's own parks: Meridian has no account that can serve the step, or none in its loaner tier. */
const PARKS: ReadonlySet<string | undefined> = new Set(["no_routable_account", LOANER_TIER_UNAVAILABLE])
/** The `source.client` opencode writes when it recovers an interrupted exact resubmission. */
const RECOVERY = "parked-child-recovery"
const resubmittableRecoveries: ReadonlySet<string | undefined> = new Set(["never-dispatched", "source-changed"])

/** What the parent can do about a child's pause. */
export type PauseAction = "park" | "resubmit-recovery" | "relaunch-outcome-unknown" | "relaunch" | "other"

/**
 * `evidenceKind` is read from the stored pause; `session.status()` drops that engine-only evidence but keeps `recovery`
 * and, on a recovery the engine can send again, the refusal record (`carriesRefusal`).
 */
export function pauseAction(pause: {
  readonly client?: string
  readonly evidenceKind?: string
  readonly recovery?: string
  readonly carriesRefusal: boolean
}): PauseAction {
  if (PARKS.has(pause.client)) return "park"
  if (pause.client !== RECOVERY) return "other"
  if (pause.recovery === "outcome-unknown") return "relaunch-outcome-unknown"
  const kind = pause.evidenceKind ?? (pause.carriesRefusal ? pause.recovery : undefined)
  return resubmittableRecoveries.has(kind) ? "resubmit-recovery" : "relaunch"
}

const cancelCall = (taskID: string) => `\`background_cancel(taskId="${taskID}")\``
const RELAUNCH_COST = "Work the paused child has already done may then run again. background_cancel stops only that child, not background tasks it started itself."
const PROVIDER_VALUES = MODEL_PROVIDERS.map((provider) => `provider="${provider}"`).join(" or ")

/**
 * What a parent can do instead of waiting for a parked child that cannot be resubmitted now, and what it costs. A new child
 * on the parent's own route would only wait for the same pool, unless the parent has left that pool since; and the task
 * tool offers `provider`, which names the model family and keeps the parent's loaner tier, only where it is configured.
 * The new one comes first, in the background, because the call can be refused and a foreground one returns only at its end.
 */
export function relaunchInstead(taskID: string): string {
  return `If you do not want to wait, start a new \`task\` in the background on another provider: with a category or subagent_type (not task_id or fork) and ${PROVIDER_VALUES}. As soon as that call returns a task ID, cancel this one with ${cancelCall(taskID)}, or both may run. If the call is refused, or your \`task\` tool has no \`provider\`, leave this one waiting: without \`provider\` a new child runs on the accounts your own session uses now, and where this child is parked there too, it only waits for the same pool. ${RELAUNCH_COST}`
}

const PARK_GOES_ON = "A parked child goes on by itself once its pool can route again."

/**
 * What is left to the parent once a resubmission was refused as something another route does not help with. It depends on
 * what holds the child: a recovery never goes on by itself, and a child under any other pause, or none, is not to be cancelled.
 * Without a `taskID` this owner does not track the task: background_cancel cannot stop it, and a second child could run beside it.
 */
export function afterRefusal(action: PauseAction | undefined, taskID?: string): string | undefined {
  if (taskID === undefined) return action === "park" ? PARK_GOES_ON : undefined
  if (action === "park") return `${PARK_GOES_ON} ${relaunchInstead(taskID)}`
  if (action === "resubmit-recovery") return `It does not go on by itself: cancel it with ${cancelCall(taskID)} and relaunch it. ${RELAUNCH_COST}`
  return undefined
}

/** The `source.client` Portal writes when a person pauses a session there. */
const PORTAL = "portal"

/**
 * Who holds a pause that is neither a park nor a recovery: a person, the child's parent through its own pause tool, or
 * someone the record does not name. The pause tool sets no client; a transfer or restart that a call of the parent
 * started carries the parent's session id and a client of its own, so it is not the parent's pause.
 */
export type PauseHolder = "person" | "parent" | "unrecorded"

export function pauseHolder(
  pause: { readonly root?: string; readonly source: { readonly kind?: string; readonly sessionID?: string; readonly client?: string } },
  parentSessionID: string | undefined,
): PauseHolder {
  const { source } = pause
  if (source.kind === "tui" || (source.kind === "api" && source.client === PORTAL)) return "person"
  const parents = pause.root === undefined && source.kind === "tool" && source.client === undefined
  return parents && parentSessionID !== undefined && source.sessionID === parentSessionID ? "parent" : "unrecorded"
}

export const pauseSource = z.object({
  kind: z.enum(["tui", "tool", "api"]),
  sessionID: z.string().optional(),
  sessionTitle: z.string().optional(),
  machine: z.string().optional(),
  tool: z.string().optional(),
  client: z.string().optional(),
})

export const resubmissionRequest = z.object({
  version: z.literal(1),
  expectedPauseAt: z.number().int().nonnegative(),
  expectedPauseSource: pauseSource,
  retryUserID: z.string().min(1),
  refusedAssistantID: z.string().min(1),
  operationID: z.string().uuid(),
  messageID: z.string().min(1),
  selection: z.object({
    agent: z.string().min(1),
    model: z.object({ providerID: z.string().min(1), modelID: z.string().min(1), variant: z.string().optional() }),
  }),
  fence: z.object({
    machineId: z.string().min(1),
    authority: z.object({ kind: z.literal("execution"), epoch: z.literal(0) }),
    deadlineMs: z.number().int().positive(),
  }),
})

export const refusalMessages = {
  stale: "The child’s pause or its waiting turn changed. Inspect the task’s current status.",
  unsafe: "The child cannot be resubmitted safely from where it is now, for example because its turn has already done some work or its stored history is dated ahead of the machine's clock.",
  "competing-input": "The child has other admitted or held input. Resolve it before resubmitting.",
  "agent-change": "The original and retry messages name different agents. Exact resubmission must keep the child’s original agent.",
  "source-changed": "The original prompt changed after admission and nothing was sent. Review the prompt, then resubmit again.",
  "outcome-unknown": "The child’s last step may already have run, so resubmitting it could run it twice. Cancel the task and relaunch it.",
  "not-resubmittable": "opencode recovered this child’s interrupted resubmission but left nothing it can resubmit. Cancel the task and relaunch it.",
  "unsupported-route": "The engine rejected this route. The child must keep its original agent and use a supported provider/model different from the refused one. Explicit autoSwitch or autoReturn set to on also blocks exact resubmission.",
  conflict: "The operation or message ID conflicts with an existing engine record. Inspect the child before trying again.",
  "wrong-home": "The engine that received this request is not the child’s execution home.",
  expired: "The engine’s admission deadline passed. Inspect the task before retrying.",
  unverified: "The engine could not verify this child’s local owner or resubmission record.",
  unsupported: "This OpenCode owner does not support exact child resubmission.",
} as const

/** Refusals of a paused child that another route does not help with. */
export const leavesRelaunch: ReadonlySet<string> = new Set<keyof typeof refusalMessages>(["unsafe", "agent-change"])

/** Refusals OMO gives on its own, before asking the engine, which never sends these codes. */
export const localRefusalMessages = {
  "user-paused": "A person paused this child, or a session above it. Its parent cannot resubmit it under a person's pause, and nothing was sent. It goes on when that person unpauses it.",
  "parent-paused": "Your session paused this child with a tool. A resubmission cannot lift that pause, and nothing was sent. Unpausing it lets it carry on from where it stopped on its current route; there is then no park left to resubmit.",
  held: "This child is held by a pause on it or on a session above it that is not recorded as a person's or as your session's own. A resubmission cannot lift that pause, and nothing was sent.",
} as const

export const resubmissionReply = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("accepted"), messageID: z.string(), dispatch: z.enum(["pending", "claimed"]) }),
  z.object({ kind: z.literal("refused"), code: z.enum(Object.keys(refusalMessages) as [keyof typeof refusalMessages]) }),
])
