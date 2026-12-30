import { randomUUID } from "node:crypto"
import { realpathSync, statSync } from "node:fs"
import { isDarwinAutomountTriggerPath } from "@oh-my-opencode/utils/path-containment"
import { z } from "zod"
import { dispatchInternalPrompt, releasePromptAsyncReservation } from "../../shared/prompt-async-gate"
import { isAmbiguousPostDispatchPromptFailure } from "../../shared/prompt-failure-classifier"
import { promptOriginDispatchOptions, type PromptOrigin } from "../../shared/prompt-origin"
import { createPromptTimeoutContext, PROMPT_TIMEOUT_MS } from "../../shared/prompt-timeout-context"
import { log } from "../../shared/logger"
import type { ReserveOwnerWork } from "../running-jobs/owner-idle"
import type { OpencodeClient } from "./constants"
import type { BackgroundTask } from "./types"
import { TaskRecoveryError, TaskRecoveryStore, type TaskRecoveryRecord } from "./task-recovery-store"
import { openChildSessionPresence } from "./child-session-presence"
import {
  DEFAULT_RECOVERY_SWEEP_MIN_AGE_MS,
  RECOVERY_SWEEP_BUDGET,
  RECOVERY_SWEEP_INTERVAL_MS,
  RECOVERY_SWEEP_START_DELAY_MS,
  sweepTaskRecoveryRecords,
} from "./task-recovery-sweep"
import { currentOwnerProcess } from "./owner-process-identity"
import { probeTaskOwner, TaskWorkerOwnership } from "./task-worker-ownership"

const RecoverableSessionSchema = z.object({
  id: z.string(),
  parentID: z.string().optional(),
  directory: z.string(),
  title: z.string().optional(),
  time: z.object({ archived: z.number().optional() }).optional(),
})
const HistorySchema = z.array(
  z.object({
    info: z.object({
      role: z.string(),
      agent: z.string().optional(),
      providerID: z.string().optional(),
      modelID: z.string().optional(),
      variant: z.string().nullish(),
      model: z.object({ providerID: z.string(), modelID: z.string() }).optional(),
    }),
  }),
)

/** Symlinks give one directory several paths, and OpenCode stores a session's as the real one. */
function realDirectory(path: string): string | undefined {
  // A session moved here from Linux can name a path under /home, where a stuck macOS automounter never answers.
  if (isDarwinAutomountTriggerPath(path)) return undefined
  try {
    return realpathSync.native(path)
  } catch (error) {
    if (!(error instanceof Error)) throw error
    return undefined
  }
}

/** Why a session is not the child that `record` describes, or undefined when it is. */
function childMismatch(
  child: z.infer<typeof RecoverableSessionSchema>,
  record: Pick<TaskRecoveryRecord, "parentSessionId" | "cwd">,
): string | undefined {
  if (child.time?.archived !== undefined) return "child session is archived"
  if (child.parentID !== record.parentSessionId) return `child session is not a child of ${record.parentSessionId}`
  const recorded = realDirectory(record.cwd)
  if (recorded === undefined) return `the task's directory ${record.cwd} no longer exists or cannot be read`
  if (realDirectory(child.directory) !== recorded)
    return `child session is in ${child.directory}, but its task ran in ${record.cwd}`
  return undefined
}

type TaskRecoveryOptions = {
  readonly canDispatch: () => boolean
  readonly config?: { readonly recoverySweepMinAgeMs?: number }
  readonly reserveOwnerWork?: ReserveOwnerWork
}

export class TaskRecovery {
  private readonly store = new TaskRecoveryStore()
  private readonly generations = new Map<string, string>()
  private closed = false
  private readonly worker: TaskWorkerOwnership
  private sweepTimer?: ReturnType<typeof setTimeout>

  constructor(
    private readonly client: OpencodeClient,
    private readonly options: TaskRecoveryOptions,
  ) {
    this.worker = new TaskWorkerOwnership(async (sessionId, generation) => {
      if (!this.owns(sessionId, generation) || !this.generations.has(sessionId)) return "unknown"
      const response = await this.client.session.status()
      return response.error ? "unknown" : "owned"
    })
    this.scheduleSweep(RECOVERY_SWEEP_START_DELAY_MS)
  }

  private scheduleSweep(delayMs: number): void {
    if (this.closed) return
    this.sweepTimer = setTimeout(() => {
      void this.sweep()
    }, delayMs)
    this.sweepTimer.unref?.()
  }

  private async sweep(): Promise<void> {
    const sessions = await openChildSessionPresence()
    try {
      const result = await sweepTaskRecoveryRecords({
        store: this.store,
        minAgeMs: this.options.config?.recoverySweepMinAgeMs ?? DEFAULT_RECOVERY_SWEEP_MIN_AGE_MS,
        intervalMs: RECOVERY_SWEEP_INTERVAL_MS,
        budget: RECOVERY_SWEEP_BUDGET,
        childPresence: async (sessionId) => sessions?.lookup(sessionId) ?? "unknown",
        shouldContinue: () => !this.closed,
      })
      if (result.removed.length > 0) {
        log("[background-agent] Removed stale task recovery files:", {
          examined: result.examined,
          removed: result.removed,
        })
      }
    } catch (error) {
      if (!(error instanceof Error)) throw error
      log("[background-agent] Task recovery sweep failed:", { error: error.message })
    } finally {
      sessions?.close()
      this.scheduleSweep(RECOVERY_SWEEP_INTERVAL_MS)
    }
  }

  async forget(sessionId: string): Promise<void> {
    this.generations.delete(sessionId)
    try {
      await this.store.locked(sessionId, async () => {
        this.store.remove(sessionId)
      })
    } catch (error) {
      if (!(error instanceof Error)) throw error
      log("[background-agent] Kept task recovery record of a deleted session:", { sessionId, error: error.message })
    }
  }

  generation(sessionId: string): string | undefined {
    return this.generations.get(sessionId)
  }

  hasRecord(sessionId: string): boolean {
    return this.store.read(sessionId) !== undefined
  }

  releaseRuntimeOwnership(sessionId: string): void {
    this.generations.delete(sessionId)
  }

  async configurationForSync(
    sessionId: string,
  ): Promise<Pick<TaskRecoveryRecord, "agent" | "model" | "tools"> | undefined> {
    if (!this.store.read(sessionId)) return undefined
    const task = await this.recover(sessionId)
    const tools = this.tools(sessionId)
    if (!tools) throw new TaskRecoveryError(sessionId, "recovered tool restrictions are unavailable")
    return { agent: task.agent, model: task.model, tools }
  }

  owns(sessionId: string | undefined, generation?: string): boolean {
    if (this.closed) return false
    if (!sessionId || !this.generations.has(sessionId)) return true
    const expected = generation ?? this.generations.get(sessionId)
    try {
      return this.store.read(sessionId)?.generation === expected && this.generations.get(sessionId) === expected
    } catch (error) {
      if (!(error instanceof Error)) throw error
      return false
    }
  }

  /** Once `signal` has aborted, nothing is written any more. */
  async persist(task: BackgroundTask, tools: Record<string, boolean>, cwd: string, signal?: AbortSignal): Promise<void> {
    const sessionId = task.sessionId
    if (!sessionId) throw new TaskRecoveryError(task.id, "missing child identity")
    await this.store.locked(sessionId, async () => {
      const previous = this.store.read(sessionId)
      if (previous && (!this.generations.has(sessionId) || !this.owns(sessionId))) {
        throw new TaskRecoveryError(sessionId, "child belongs to another owner")
      }
      if (this.closed) throw new TaskRecoveryError(sessionId, "owner shut down")
      const owner = await this.worker.open()
      const ownerProcess = await currentOwnerProcess()
      const generation = randomUUID()
      const record: TaskRecoveryRecord = {
        version: 1,
        taskId: task.id,
        sessionId,
        parentSessionId: previous?.parentSessionId ?? task.parentSessionId,
        agent: task.agent,
        cwd,
        owner,
        ownerProcess,
        resubmission: previous?.resubmission,
        generation,
        tools,
        model: task.model,
        category: task.category,
        teamRunId: task.teamRunId,
        concurrencyGroup: task.concurrencyGroup,
        fallbackChain: task.fallbackChain,
        sessionPermission: task.sessionPermission,
      }
      signal?.throwIfAborted()
      this.store.write(record)
      this.generations.set(sessionId, generation)
    })
  }

  /** `signal` ends the reads. Once it has aborted, nothing is written any more. */
  async recover(sessionId: string, signal?: AbortSignal): Promise<BackgroundTask> {
    if (this.closed) throw new TaskRecoveryError(sessionId, "owner shut down")
    return this.store.locked(sessionId, async () => {
      const record = this.store.read(sessionId)
      if (!record)
        throw new TaskRecoveryError(sessionId, "no provable native owner metadata (legacy or unrelated child)")
      const owner = await this.worker.open()
      const ownedHere =
        record.owner.id === owner.id && record.owner.hostname === owner.hostname && record.owner.port === owner.port
      if (
        !ownedHere &&
        (await probeTaskOwner({ ...record, recordedAt: statSync(this.store.path(sessionId)).mtimeMs })) !== "dead"
      )
        throw new TaskRecoveryError(sessionId, "owner is live or its liveness is unknown")
      const response = await this.client.session.get({ path: { id: sessionId }, query: { directory: record.cwd }, signal })
      const session = RecoverableSessionSchema.safeParse(response.data)
      if (response.error || !session.success || session.data.id !== sessionId)
        throw new TaskRecoveryError(sessionId, "child session is missing or cannot be read")
      const mismatch = childMismatch(session.data, record)
      if (mismatch !== undefined) throw new TaskRecoveryError(sessionId, mismatch)
      const messages = await this.client.session.messages({ path: { id: sessionId }, query: { directory: record.cwd }, signal })
      const history = HistorySchema.safeParse(messages.data)
      if (messages.error || !history.success) {
        const details = history.success
          ? "SDK error"
          : history.error.issues.map((issue) => `${issue.code}:${issue.path.join(".")}`).join(",")
        throw new TaskRecoveryError(sessionId, `child history unavailable (${details})`)
      }
      const last = history.data.findLast(
        (message) => message.info.role === "user" || message.info.role === "assistant",
      )?.info
      const model =
        record.model ??
        last?.model ??
        (last?.providerID && last.modelID
          ? { providerID: last.providerID, modelID: last.modelID, variant: last.variant ?? undefined }
          : undefined)
      if (this.closed) throw new TaskRecoveryError(sessionId, "recovering owner shut down")
      const ownerProcess = await currentOwnerProcess()
      signal?.throwIfAborted()
      const generation = randomUUID()
      this.store.write({ ...record, model, owner, ownerProcess, generation })
      this.generations.set(sessionId, generation)
      return {
        id: record.taskId,
        sessionId,
        parentSessionId: record.parentSessionId,
        parentMessageId: "",
        agent: record.agent,
        description: session.data.title ?? record.agent,
        prompt: "",
        status: "interrupt",
        model,
        cwd: record.cwd,
        category: record.category,
        teamRunId: record.teamRunId,
        concurrencyGroup: record.concurrencyGroup,
        fallbackChain: record.fallbackChain,
        sessionPermission: record.sessionPermission,
      }
    })
  }

  tools(sessionId: string): Record<string, boolean> | undefined {
    return this.generations.has(sessionId) ? this.store.read(sessionId)?.tools : undefined
  }

  async ownerIdentity(): Promise<Pick<TaskRecoveryRecord, "owner" | "ownerProcess">> {
    const [owner, ownerProcess] = await Promise.all([this.worker.open(), currentOwnerProcess()])
    return { owner, ownerProcess }
  }

  async dispatch(
    input: Parameters<OpencodeClient["session"]["promptAsync"]>[0],
    generation: string | undefined,
    options: {
      readonly promptOrigin: PromptOrigin
      readonly isCurrent: () => boolean | Promise<boolean>
      readonly onDispatchStarted?: () => void
      /**
       * Read the history for an open tool call first (default). Off only for a child that has no turn of its own: a
       * new one, or a fork whose history is the parent's copy.
       */
      readonly checkToolState?: boolean
    },
  ): Promise<void> {
    using ownerWork = this.options.reserveOwnerWork?.()
    const timeout = createPromptTimeoutContext({}, PROMPT_TIMEOUT_MS)
    try {
      const result = await dispatchInternalPrompt({
        mode: "async",
        client: this.client,
        sessionID: input.path.id,
        input: { ...input, signal: timeout.signal },
        source: "background-agent-launch",
        settleMs: 0,
        ...promptOriginDispatchOptions(options.promptOrigin),
        queueBehavior: "defer",
        ...(options.checkToolState !== undefined && { checkToolState: options.checkToolState }),
        shouldDispatch: () => this.options.canDispatch() && this.owns(input.path.id, generation) && options.isCurrent(),
        reserveDispatch: this.options.reserveOwnerWork,
        onDispatchStarted: options.onDispatchStarted,
      })
      if (timeout.wasTimedOut())
        throw new TaskRecoveryError(input.path.id, `prompt timed out after ${PROMPT_TIMEOUT_MS}ms`)
      switch (result.status) {
        case "dispatched":
        case "queued":
          return
        case "failed":
          if (isAmbiguousPostDispatchPromptFailure(result)) return
          releasePromptAsyncReservation(input.path.id, "background-agent-launch")
          throw result.error
        case "active":
        case "history-unknown":
        case "reserved":
        case "cancelled":
        case "unavailable":
          throw new TaskRecoveryError(input.path.id, `prompt dispatch ${result.status}`)
        default: {
          const exhaustive: never = result
          throw exhaustive
        }
      }
    } finally {
      timeout.cleanup()
    }
  }

  close(): void {
    this.closed = true
    this.generations.clear()
    clearTimeout(this.sweepTimer)
    this.worker.close()
  }
}
