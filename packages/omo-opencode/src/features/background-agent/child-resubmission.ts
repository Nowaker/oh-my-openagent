import { randomUUID } from "node:crypto"
import { z } from "zod"
import { ascendingResubmissionMessageId } from "./resubmission-message-id"
import { localRefusalMessages, pauseAction, pauseSource, refusalMessages, resubmissionReply, type PauseAction, type ResubmitSelection } from "./child-resubmission-contract"
import type { OpencodeClient } from "./constants"
import { TaskRecoveryStore } from "./task-recovery-store"
import type { BackgroundTask } from "./types"

const pausedStatus = z.object({ paused: z.object({ at: z.number().int().nonnegative(), state: z.literal("paused"), source: pauseSource }) })
const ownerSession = z.object({
  parentID: z.string(),
  metadata: z.object({
    vibeterm: z.object({ lastExecution: z.object({ machineId: z.string().min(1) }) }),
    pause: z.object({
      at: z.number().int().nonnegative(),
      source: pauseSource,
      root: z.string().optional(),
      recovery: z.string().optional(),
      error: z.object({
        resubmissionEvidence: z.object({ kind: z.string().optional(), retryUserID: z.string().min(1), refusedAssistantID: z.string().min(1) }).optional(),
      }).optional(),
    }).optional(),
  }),
})
const capability = z.object({ version: z.literal(1), supported: z.literal(true) })
const historyIds = z.array(z.object({ info: z.object({ id: z.string() }) }))
const retryConflict = Symbol("retry unadmitted resubmission")
const storedUser = z.object({ info: z.object({ id: z.string(), role: z.literal("user"), agent: z.string().min(1), resubmittedFrom: z.string().nullish() }) })
const timeout = () => AbortSignal.timeout(5000)
const deadline = () => Date.now() + 20_000
const uncertain = "Resubmission outcome is uncertain. Retry background_output with the same resubmit selection to reuse the saved operation. Do not cancel or relaunch the child."
const messages = { ...refusalMessages, ...localRefusalMessages }
const refused = (code: keyof typeof messages) => `Resubmission refused (${code}): ${messages[code]}`
const pauseRefusal = {
  park: undefined,
  "resubmit-recovery": undefined,
  "relaunch-outcome-unknown": "outcome-unknown",
  relaunch: "not-resubmittable",
} as const satisfies Record<Exclude<PauseAction, "other">, keyof typeof refusalMessages | undefined>

/** The `source.client` Portal writes when a person pauses a session there. */
const PORTAL = "portal"

/**
 * Who holds a pause that is neither a park nor a recovery, so the parent is told why it cannot resubmit. A person's
 * pause, wherever it was set, is never one the parent agent is told to lift.
 */
function heldBy(pause: { readonly root?: string; readonly source: z.infer<typeof pauseSource> }, caller: string) {
  if (pause.source.kind === "tui" || (pause.source.kind === "api" && pause.source.client === PORTAL)) return "user-paused"
  if (pause.root === undefined && pause.source.kind === "tool" && pause.source.sessionID === caller) return "parent-paused"
  return "held"
}

/** The task fields a resubmission needs: a tracked task, or one an owner restart left only in its durable record. */
export type ResubmitTarget = Pick<BackgroundTask, "id" | "sessionId" | "parentSessionId" | "cwd">

export function createChildResubmitter(client: OpencodeClient) {
  const store = new TaskRecoveryStore()
  const recorded = (taskId: string): ResubmitTarget | undefined => {
    const record = store.findByTask(taskId)
    return record && { id: record.taskId, sessionId: record.sessionId, parentSessionId: record.parentSessionId, cwd: record.cwd }
  }
  const resubmit = async (task: ResubmitTarget, input: ResubmitSelection, caller: string): Promise<string> => {
    const child = task.sessionId
    if (!child || task.parentSessionId !== caller) return refused("unverified")
    const http = client["_client"]
    if (!http) return refused("unsupported")
    const url = `/session/${encodeURIComponent(child)}/exact-resubmit`
    const query = task.cwd ? { directory: task.cwd } : undefined
    const submit = async (canRetry: boolean): Promise<string | typeof retryConflict> => {
      const record = store.read(child)
      if (!record || record.taskId !== task.id || record.parentSessionId !== caller) return refused("unverified")
      const support = await http.get({ url, query, signal: timeout() })
      if (!capability.safeParse(support.data).success) return refused("unsupported")
      const status = await client.session.status({ query, signal: timeout() })
      const current = pausedStatus.safeParse(status.data?.[child])
      const session = await client.session.get({ path: { id: child }, query, signal: timeout() })
      const owner = ownerSession.safeParse(session.data)
      if (!owner.success || owner.data.parentID !== caller) return refused("unverified")
      const machineId = owner.data.metadata.vibeterm.lastExecution.machineId
      if (machineId !== process.env.VIBETERM_MACHINE_ID) return refused("wrong-home")
      const model = { providerID: input.provider, modelID: input.model, variant: input.variant }
      const prior = record.resubmission
      const sameSelection = prior && JSON.stringify(prior.request.selection.model) === JSON.stringify(model)
      const newerPark = current.success && prior && current.data.paused.at !== prior.request.expectedPauseAt
      const pause = owner.data.metadata.pause
      const evidence = pause?.error?.resubmissionEvidence
      const closedSource = prior && evidence?.kind === "source-changed" && evidence.retryUserID === prior.request.messageID
      // Replaying an accepted operation sends nothing, so only the selection it was accepted with may ask for it.
      const unpausedAccepted = prior?.outcome === "accepted" && !current.success && !pause && sameSelection
      if (prior && !prior.outcome && !sameSelection) return uncertain
      if (closedSource && !sameSelection) return refused("source-changed")
      const replay = prior && (!prior.outcome || closedSource || unpausedAccepted)
      if (prior?.outcome === "accepted" && !newerPark && !closedSource && !unpausedAccepted) return refused("stale")
      const action = pause && pauseAction({ client: pause.source.client, evidenceKind: evidence?.kind, recovery: pause.recovery, carriesRefusal: pause.error !== undefined })
      const blocked = !pause || !action ? "stale" : action === "other" ? heldBy(pause, caller) : pauseRefusal[action]
      if (!replay && blocked) return refused(blocked)
      if (!replay && (!current.success || !pause || pause.at !== current.data.paused.at ||
        JSON.stringify(pause.source) !== JSON.stringify(current.data.paused.source)))
        return refused("stale")
      let agent: string | undefined
      let messageID: string | undefined
      if (!replay && pause) {
        if (!evidence) return refused("unsafe")
        const readUser = async (messageID: string) => {
          const response = await client.session.message({ path: { id: child, messageID }, query, signal: timeout() })
          const parsed = storedUser.safeParse(response.data)
          return parsed.success && parsed.data.info.id === messageID ? parsed.data.info : undefined
        }
        const retry = await readUser(evidence.retryUserID)
        if (!retry) return refused("unsafe")
        const original = retry.resubmittedFrom ? await readUser(retry.resubmittedFrom) : retry
        if (!original) return refused("unsafe")
        if (original.agent !== retry.agent) return refused("agent-change")
        agent = original.agent
        const history = await client.session.messages({ path: { id: child }, query, signal: timeout() })
        const parsed = historyIds.safeParse(history.data)
        if (!parsed.success) return refused("unverified")
        messageID = ascendingResubmissionMessageId(parsed.data.map(({ info }) => info.id))
        if (!messageID) return refused("conflict")
      }
      const request = replay ? { ...prior.request, fence: { ...prior.request.fence, deadlineMs: deadline() } } : pause && evidence && agent && messageID && {
        version: 1 as const,
        expectedPauseAt: pause.at,
        expectedPauseSource: pause.source,
        retryUserID: evidence.retryUserID,
        refusedAssistantID: evidence.refusedAssistantID,
        operationID: randomUUID(),
        messageID,
        selection: { agent, model },
        fence: { machineId, authority: { kind: "execution" as const, epoch: 0 as const }, deadlineMs: deadline() },
      }
      if (!request) return refused("unsafe")
      if (!replay) store.write({ ...record, resubmission: { request } })
      const reply = await http.post({ url, query, body: request, headers: { "content-type": "application/json" }, signal: timeout() })
        .then((response) => response.response?.status === 200 ? resubmissionReply.safeParse(response.data) : undefined, () => undefined)
      if (!reply?.success || (reply.data.kind === "accepted" && reply.data.messageID !== request.messageID)) return uncertain
      if (reply.data.kind === "refused") {
        if (reply.data.code === "source-changed") {
          store.write({ ...record, resubmission: undefined })
          return refused(reply.data.code)
        }
        if (!replay && reply.data.code === "conflict") {
          store.write({ ...record, resubmission: undefined })
          return canRetry ? retryConflict : refused("conflict")
        }
        if (replay && prior.outcome !== "refused") return `${refused(reply.data.code)} ${uncertain}`
        store.write({ ...record, resubmission: { request, outcome: "refused" } })
        return refused(reply.data.code)
      }
      store.write({ ...record, resubmission: { request, outcome: "accepted" } })
      return `Resubmission accepted (${reply.data.dispatch}): ${request.messageID}. Existing task ${task.id} and child ${child} are unchanged.`
    }
    return store.locked(child, async () => {
      const result = await submit(true)
      if (result !== retryConflict) return result
      const retried = await submit(false)
      return retried === retryConflict ? refused("conflict") : retried
    })
  }
  return Object.assign(resubmit, { recorded })
}
