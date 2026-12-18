import { statSync } from "node:fs"
import { z } from "zod"
import { log } from "../../shared/logger"
import { isSyntheticOrInternalTextPart, stripInternalInitiatorMarkers } from "../../shared/internal-initiator-marker"
import { TaskRunStore, type TaskRunRecord } from "../running-jobs/task-run-store"
import { buildBackgroundTaskNotificationText } from "./background-task-notification-template"
import { formatDuration } from "./duration-formatter"
import type { OpencodeClient } from "./opencode-client"
import { historyFloorFromRunStarts } from "./parent-wake-history-floor"
import { identifyRunWakePart, terminalRunIDs } from "./parent-wake-run-notice"
import { resumeStoredParentWake } from "./resume-stored-parent-wake"
import type { UndeliveredParentWake } from "./parent-wake-notifier"
import { reconcileRunNotice } from "./parent-wake-run-dispatch"
import { readParentWakeSessionMessages } from "./parent-wake-session-inspector"
import { isOnlyUnreadWake, type ParentWakeSessionMessage } from "./parent-wake-session-message"
import { TaskRecoveryStore } from "./task-recovery-store"
import { probeTaskOwner } from "./task-worker-ownership"
import type { BackgroundTask } from "./types"

const RETRY_MS = 5_000
const MAX_RECOVERY_RETRIES = 24
const STATUS = z.record(z.string(), z.object({ type: z.string() }))

type RecoveryDeps = {
  readonly client: OpencodeClient
  readonly directory: string
  readonly ownerIdentity: () => Promise<Pick<TaskRunRecord, "owner" | "ownerProcess">>
  readonly queue: (sessionId: string, notification: string, shouldReply: boolean, recoverDisplaced?: true) => Promise<void>
  readonly hasPendingWake: (sessionId: string) => boolean
  readonly settleReceipts?: (sessionID: string, notice: string) => void
  readonly reserveOwnerWork?: () => Disposable
}

export class TaskRunRecovery {
  private readonly store = new TaskRunStore()
  private readonly owners = new TaskRecoveryStore()
  private readonly local = new Set<string>()
  private readonly recovered = new Set<string>()
  private readonly holds = new Map<string, UndeliveredParentWake>()
  private readonly resumed = new Map<string, string>()
  private readonly checking = new Map<string, Promise<void>>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly retries = new Map<string, number>()
  private closed = false

  constructor(private readonly deps: RecoveryDeps) {}

  start(task: BackgroundTask, ownership: Pick<TaskRunRecord, "owner" | "ownerProcess">): void {
    if (!task.runId || !task.parentSessionId) return
    const prior = this.store.read(task.parentSessionId, task.runId)
    if (prior?.terminal) return
    this.store.write({
      version: 1,
      runId: task.runId,
      taskId: task.id,
      parentSessionId: task.parentSessionId,
      directory: this.deps.directory,
      childSessionId: task.sessionId,
      childDirectory: task.cwd ?? this.deps.directory,
      agent: task.agent,
      description: task.description,
      startedAt: prior?.startedAt ?? (task.startedAt ?? task.queuedAt)?.getTime() ?? Date.now(),
      ...(task.sessionId ? {} : { prompt: task.prompt }),
      wake: task.wake,
      ...ownership,
    })
    this.local.add(task.runId)
  }

  terminal(task: Pick<BackgroundTask, "runId" | "parentSessionId">, terminal: NonNullable<TaskRunRecord["terminal"]>): void {
    if (!task.runId || !this.local.has(task.runId)) return
    const record = this.store.read(task.parentSessionId, task.runId)
    if (record && !record.terminal) this.store.write({ ...record, terminal })
    this.schedule(task.parentSessionId)
  }

  discard(task: Pick<BackgroundTask, "runId" | "parentSessionId">): void {
    if (task.runId && this.local.delete(task.runId)) {
      this.holds.delete(task.runId)
      this.recovered.delete(task.runId)
      this.resumed.delete(task.runId)
      this.store.remove(task.parentSessionId, task.runId)
    }
  }

  listHolds(): UndeliveredParentWake[] { return [...this.holds.values()] }

  recover(parentSessionId: string): Promise<void> {
    if (this.closed) return Promise.resolve()
    const previous = this.checking.get(parentSessionId)
    if (previous) return previous
    const checking = this.reconcileAdmitted(parentSessionId)
      .finally(() => this.checking.delete(parentSessionId))
    this.checking.set(parentSessionId, checking)
    return checking
  }

  private async reconcileAdmitted(parentSessionId: string): Promise<void> {
    using ownerWork = this.deps.reserveOwnerWork?.()
    try {
      await this.reconcile(parentSessionId)
    } catch (error) {
      if (!(error instanceof Error)) throw error
      log("[background-agent] Could not reconcile durable run notices:", { parentSessionId, error: error.message })
      this.schedule(parentSessionId)
    }
  }

  private schedule(parentSessionId: string): void {
    if (this.closed || this.timers.has(parentSessionId)) return
    const attempts = this.retries.get(parentSessionId) ?? 0
    if (attempts >= MAX_RECOVERY_RETRIES && ![...this.holds.values()].some((hold) => hold.sessionID === parentSessionId)) return
    try {
      using ownerWork = this.deps.reserveOwnerWork?.()
      this.retries.set(parentSessionId, Math.min(attempts + 1, MAX_RECOVERY_RETRIES))
      const timer = setTimeout(() => {
        this.timers.delete(parentSessionId)
        void this.recover(parentSessionId).catch((error: unknown) => this.logDeferredRecovery(parentSessionId, error))
      }, attempts < MAX_RECOVERY_RETRIES ? RETRY_MS : 60_000)
      timer.unref?.()
      this.timers.set(parentSessionId, timer)
    } catch (error) {
      this.logDeferredRecovery(parentSessionId, error)
    }
  }

  private logDeferredRecovery(parentSessionId: string, error: unknown): void {
    if (!(error instanceof Error)) throw error
    // The next claim can retry from the durable store without a process-local timer.
    log("[background-agent] Kept durable task run notices after deferred reconciliation:", { parentSessionId, error: error.message })
  }

  private async reconcile(parentSessionId: string): Promise<void> {
    const records = this.store.list(parentSessionId).filter((record) => record.directory === this.deps.directory)
    if (records.length === 0) {
      this.retries.delete(parentSessionId)
      return
    }
    const hasPendingWake = this.deps.hasPendingWake(parentSessionId)
    if (hasPendingWake && !records.some((record) => !this.local.has(record.runId) || this.recovered.has(record.runId))) {
      this.schedule(parentSessionId)
      return
    }
    const history = await readParentWakeSessionMessages(this.deps.client, { sessionID: parentSessionId,
      directory: this.deps.directory, scanOlder: true, since: historyFloorFromRunStarts(records.map((record) => record.startedAt)) })
    if (this.closed) return
    if (!history) {
      this.schedule(parentSessionId)
      return
    }
    for (const record of records) {
      if (this.closed) return
      const local = this.local.has(record.runId)
      if (local && !record.terminal) continue
      if (hasPendingWake && local && !this.recovered.has(record.runId)) {
        this.schedule(parentSessionId)
        continue
      }
      if (!local && !(await this.previousOwnerStopped(record))) {
        this.schedule(parentSessionId)
        continue
      }
      if (this.closed) return
      const terminal = record.terminal ?? { notification: interruptedNotice(record), shouldReply: true }
      if (!local) {
        const claimed = await this.store.claim(record, { ...await this.deps.ownerIdentity(), terminal })
        if (!claimed || this.closed) continue
        this.local.add(record.runId)
        this.recovered.add(record.runId)
      }
      const stored = storedResultForRun(parentSessionId, record.runId, history.messages)
      if (stored?.kind === "legacy-group") {
        this.hold(record, terminal.notification, "legacy-group-admission-unverified")
        this.schedule(parentSessionId)
        continue
      }
      const notice = stored?.notice ?? terminal.notification
      const recovered = this.recovered.has(record.runId)
      const input = { sessionID: parentSessionId, notice, history,
        wantsReply: terminal.shouldReply, noReply: !terminal.shouldReply, tracked: false }
      const ordinary = reconcileRunNotice(input)
      const displaced = recovered && ordinary.kind === "held" && ordinary.unansweredMessageID !== undefined &&
        this.resumed.get(record.runId) !== ordinary.unansweredMessageID && !isOnlyUnreadWake(history.messages, ordinary.unansweredMessageID)
      const decision = displaced ? reconcileRunNotice({ ...input, recoverDisplaced: true }) : ordinary
      if (decision.kind === "settled") {
        this.deps.settleReceipts?.(parentSessionId, notice)
        this.discard(record)
        continue
      }
      if (decision.kind === "held" && recovered) {
        this.hold(record, notice, decision.reason)
        const messageID = decision.unansweredMessageID
        if (messageID && this.resumed.get(record.runId) !== messageID && isOnlyUnreadWake(history.messages, messageID)) {
          if (await resumeStoredParentWake(this.deps.client, { sessionID: parentSessionId, directory: this.deps.directory, messageID })) {
            this.resumed.set(record.runId, messageID)
          }
        }
      }
      if (decision.kind === "send" && (displaced || (!hasPendingWake && (recovered || decision.part.text !== stripInternalInitiatorMarkers(notice))))) {
        this.holds.delete(record.runId)
        await this.deps.queue(parentSessionId, notice, terminal.shouldReply,
          displaced || decision.part.text !== stripInternalInitiatorMarkers(notice) ? true : undefined)
      }
      this.schedule(parentSessionId)
    }
  }

  private hold(record: TaskRunRecord, notice: string, reason: string): void {
    this.holds.set(record.runId, { sessionID: record.parentSessionId, queuedAt: record.startedAt,
      notifications: [notice], holdReason: reason, holds: [{ notice, reason }] })
  }

  private async previousOwnerStopped(record: TaskRunRecord): Promise<boolean> {
    const previousOwner = await probeTaskOwner({
      ...record,
      sessionId: record.childSessionId ?? record.runId,
      generation: record.runId,
    })
    if (previousOwner !== "dead") return false
    if (record.terminal || !record.childSessionId) return true
    const child = this.owners.read(record.childSessionId)
    if (child) {
      const childOwner = await probeTaskOwner({ ...child, recordedAt: statSync(this.owners.path(child.sessionId)).mtimeMs })
      if (childOwner !== "dead") return false
    }
    const directory = record.childDirectory ?? record.directory
    const response = await this.deps.client.session.status({ query: { directory } })
    if (response.error) return false
    const statuses = STATUS.safeParse(response.data)
    const status = statuses.data?.[record.childSessionId]
    return statuses.success && (status === undefined || status.type === "idle" || status.type === "interrupted")
  }

  close(): void {
    this.closed = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }
}

function storedResultForRun(sessionID: string, runID: string, history: readonly ParentWakeSessionMessage[]):
  { readonly kind: "keyed"; readonly notice: string } | { readonly kind: "legacy-group" } | undefined {
  let legacyGroup = false
  for (const message of history) {
    if ((message.info?.role ?? message.role) !== "user") continue
    for (const part of message.parts ?? []) {
      if (part.type !== "text" || !part.text) continue
      const notice = stripInternalInitiatorMarkers(part.text)
      if (!terminalRunIDs(notice).includes(runID)) continue
      if (identifyRunWakePart(sessionID, notice).key === part.metadata?.omoParentWake) return { kind: "keyed", notice }
      if (part.metadata?.omoParentWake === undefined && isSyntheticOrInternalTextPart(part) &&
        /^<system-reminder>\r?\n\[BACKGROUND TASK GROUP COMPLETE\]/.test(notice)) legacyGroup = true
    }
  }
  return legacyGroup ? { kind: "legacy-group" } : undefined
}

function interruptedNotice(record: TaskRunRecord): string {
  return buildBackgroundTaskNotificationText({
    task: {
      id: record.taskId,
      runId: record.runId,
      sessionId: record.childSessionId,
      description: record.description,
      status: "interrupt",
      error: "The previous OpenCode process stopped before this background run reported its result.",
    },
    duration: formatDuration(new Date(record.startedAt)),
    statusText: "INTERRUPTED",
    allComplete: true,
    remainingCount: 0,
  })
}
