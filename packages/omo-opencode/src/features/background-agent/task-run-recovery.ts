import { statSync } from "node:fs"
import { z } from "zod"
import { personStoppedAt } from "../../hooks/shared/last-turn-messages"
import { log } from "../../shared/logger"
import { isSyntheticOrInternalTextPart } from "../../shared/internal-initiator-marker"
import { TaskRunStore, type TaskRunRecord } from "../running-jobs/task-run-store"
import { buildBackgroundTaskNotificationText, buildOldResultsNotificationText, mergeAnalysisNotices, type OldTaskResult } from "./background-task-notification-template"
import { formatDuration } from "./duration-formatter"
import type { OpencodeClient } from "./opencode-client"
import { type ParentHistoryChanges, UnchangedHistory } from "./parent-wake-history-changes"
import { lastCompactionIndex, oldResultStanding } from "./old-result-standing"
import { historyFloorFromRunStarts } from "./parent-wake-history-floor"
import { identifyRunWakePart, shownNotice, storedNotice, terminalRunIDs } from "./parent-wake-run-notice"
import { resumeStoredParentWake } from "./resume-stored-parent-wake"
import type { UndeliveredParentWake } from "./parent-wake-notifier"
import type { NoticeSightings } from "./notice-sightings"
import { reconcileRunNotice } from "./parent-wake-run-dispatch"
import { readParentWakeSessionMessages } from "./parent-wake-session-inspector"
import { getParentWakeMessageCreatedAt } from "./parent-wake-message-activity"
import { isOnlyUnreadWake, type ParentWakeSessionMessage } from "./parent-wake-session-message"
import { MAX_SEPARATE_OLD_RESULTS, OLD_RESULT_AGE_MS, RUN_ADOPTION_RETRIES } from "./constants"
import { TaskRecoveryStore } from "./task-recovery-store"
import { probeTaskOwner } from "./task-worker-ownership"
import type { BackgroundTask, BackgroundTaskResultWake } from "./types"

const RETRY_MS = 5_000
const MAX_RECOVERY_RETRIES = 24
/** A child whose last message cannot be read in this many passes is treated as finished long ago. */
const MAX_CHILD_READS = 5
const STATUS = z.record(z.string(), z.object({ type: z.string(), paused: z.unknown().optional() }))
const PARENT = z.object({ id: z.string(), time: z.object({ archived: z.number().optional() }).optional(),
  metadata: z.unknown().optional(), revert: z.unknown().optional() })
const HOME = z.object({ vibeterm: z.object({ lastExecution: z.object({ machineId: z.string().min(1) }) }) })

/**
 * What became of a run whose owner is not this process; "unknown" when a read failed and the next try may tell.
 */
type PreviousOwner = "live" | "stopped" | "working" | "unknown"

type OldResult = { readonly notice: string; readonly storedBefore: boolean; readonly finishedAt: number; readonly result: OldTaskResult }

type AnalysisResult = { readonly record: TaskRunRecord; readonly notice: string; readonly wantsReply: boolean }

type RecoveryDeps = {
  readonly client: OpencodeClient
  readonly directory: string
  readonly ownerIdentity: () => Promise<Pick<TaskRunRecord, "owner" | "ownerProcess">>
  readonly queue: (sessionId: string, notification: string, shouldReply: boolean, recoverDisplaced?: true, sentAgain?: true) => Promise<void>
  readonly hasPendingWake: (sessionId: string) => boolean
  /** Whether this run's result is already queued, being sent or awaiting its receipt. Without it any owed wake counts. */
  readonly owesRun?: (sessionId: string, runId: string) => boolean
  readonly settleReceipts?: (sessionID: string, notice: string) => void
  readonly reserveOwnerWork?: () => Disposable
  /** Tracks a claimed run whose child still works or waits, without prompting it; false when it cannot. */
  readonly adopt?: (record: TaskRunRecord) => Promise<boolean>
  /** Lets the retry timer skip the read of a history that has not changed; without it every retry reads. */
  readonly historyChanges?: ParentHistoryChanges
  readonly sightings?: NoticeSightings
}

export class TaskRunRecovery {
  private readonly store = new TaskRunStore()
  private readonly owners = new TaskRecoveryStore()
  private readonly local = new Set<string>()
  private readonly recovered = new Set<string>()
  /** Cancelled runs whose stored notice has no result yet; the final notice replaces it. */
  private readonly cancelled = new Set<string>()
  /**
   * Runs whose stored notice nothing follows any more, because it starts no turn: it waits quietly, or it came in before
   * a person's Stop. An undo of that turn deletes it with the next prompt; a missing one is then sent again, unlike one that still waits for its group.
   * Each with its parent.
   */
  private readonly letGoRuns = new Map<string, string>()
  private readonly holds = new Map<string, UndeliveredParentWake>()
  private readonly resumed = new Map<string, string>()
  /** When each recovered run's child was last active, read once so a result keeps the treatment it started with. */
  private readonly lastActive = new Map<string, number>()
  private readonly failedChildReads = new Map<string, number>()
  /** The owner each run had when it got its one extra pass beyond the retry limit. */
  private readonly extraPasses = new Map<string, string>()
  private readonly checking = new Map<string, Promise<void>>()
  /** The parents whose running pass is a startup pass. */
  private readonly startingUp = new Set<string>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly retries = new Map<string, number>()
  /** Checks that found only quiet results no turn has read. They have a limit of their own, so what ends later keeps its checks. */
  private readonly quietRetries = new Map<string, number>()
  /** The parents whose last complete check was one of those. */
  private readonly onlyQuiet = new Set<string>()
  private readonly startupTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly startupRetries = new Map<string, number>()
  /** Startup passes look at other records than passes started by parent activity, so each remembers its own checks. */
  private readonly unchanged?: { readonly startup: UnchangedHistory; readonly activity: UnchangedHistory }
  private closed = false

  constructor(private readonly deps: RecoveryDeps) {
    this.unchanged = deps.historyChanges &&
      { startup: new UnchangedHistory(deps.historyChanges), activity: new UnchangedHistory(deps.historyChanges) }
  }

  start(task: BackgroundTask, ownership: Pick<TaskRunRecord, "owner" | "ownerProcess">): void {
    if (!task.runId || !task.parentSessionId) return
    const prior = this.store.read(task.parentSessionId, task.runId)
    if (prior?.terminal) return
    const record: TaskRunRecord = {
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
      resultWake: task.resultWake,
      adoptAtStart: true,
      ...(task.analysis && task.groupId ? { analysis: { group: task.groupId, ...task.analysis } } : {}),
      ...ownership,
    }
    try {
      this.store.write(record)
    } catch (error) {
      // The write can fail after it has published the record. That run is recorded: left alone, the next owner would call it interrupted.
      const stored = this.store.read(record.parentSessionId, record.runId)
      if (stored?.owner.id !== record.owner.id || stored.childSessionId !== record.childSessionId) throw error
      log("[background-agent] Recorded a background run, although storing it reported a failure:", { runId: record.runId, error: String(error) })
    }
    this.local.add(task.runId)
  }

  terminal(task: Pick<BackgroundTask, "runId" | "parentSessionId">, terminal: NonNullable<TaskRunRecord["terminal"]>): void {
    if (!task.runId || !this.local.has(task.runId)) return
    const record = this.store.read(task.parentSessionId, task.runId)
    if (record && (!record.terminal || this.cancelled.has(task.runId))) this.store.write({ ...record, terminal })
    this.cancelled.delete(task.runId)
    this.retries.delete(task.parentSessionId)
    this.schedule(task.parentSessionId)
  }

  /** Stores a cancel at once. The final notice first reads the child, and an owner that ends before then must not leave a run that looks unfinished. */
  cancel(task: Pick<BackgroundTask, "runId" | "parentSessionId">, notification: string): void {
    if (!task.runId || !this.local.has(task.runId)) return
    const record = this.store.read(task.parentSessionId, task.runId)
    if (!record || record.terminal) return
    this.store.write({ ...record, terminal: { notification, shouldReply: record.resultWake !== "queue" } })
    this.cancelled.add(task.runId)
  }

  /** Keeps a person's choice for the run's result over a restart. */
  setResultWake(task: Pick<BackgroundTask, "runId" | "parentSessionId">, resultWake: BackgroundTaskResultWake): void {
    if (!task.runId || !this.local.has(task.runId)) return
    const record = this.store.read(task.parentSessionId, task.runId)
    if (!record) return
    this.store.write({ ...record, resultWake,
      ...(record.terminal ? { terminal: { ...record.terminal, shouldReply: resultWake === "turn" } } : {}) })
  }

  discard(task: Pick<BackgroundTask, "runId" | "parentSessionId">): void {
    if (task.runId && this.local.delete(task.runId)) {
      this.holds.delete(task.runId)
      this.recovered.delete(task.runId)
      this.letGoRuns.delete(task.runId)
      this.cancelled.delete(task.runId)
      this.resumed.delete(task.runId)
      this.lastActive.delete(task.runId)
      this.failedChildReads.delete(task.runId)
      this.extraPasses.delete(task.runId)
      this.store.remove(task.parentSessionId, task.runId)
    }
  }

  letGo(parentSessionId: string, runIds: readonly string[]): void {
    for (const runId of runIds) if (this.local.has(runId)) this.letGoRuns.set(runId, parentSessionId)
  }

  listHolds(): UndeliveredParentWake[] { return [...this.holds.values()] }

  /**
   * At owner start: adopt or report the runs whose owner died, without waiting for parent activity. Only for the session
   * this process opened: another tab's session would get its turns and children in this process, where that tab can
   * neither show nor stop them. It waits out a pass already running for the parent instead of being folded into it.
   */
  async startup(parentSessionId: string, recheck = false): Promise<void> {
    for (let running = this.checking.get(parentSessionId); running; running = this.checking.get(parentSessionId)) await running
    await this.recover(parentSessionId, true, recheck)
  }

  /**
   * `recheck` marks a pass a timer starts: it may skip the read of a history that has not changed. A pass joins the one
   * already running for the parent, except that parent activity waits out a startup pass and then runs its own: a
   * startup pass gives up after its retries, and only the other kind keeps checking what is still held. That activity is
   * a person's message, with which OpenCode deletes what an undo took back just after this pass: for a parent with a
   * run that was let go, the checks start over.
   */
  recover(parentSessionId: string, startup = false, recheck = false): Promise<void> {
    if (this.closed) return Promise.resolve()
    if (!startup && !recheck && [...this.letGoRuns.values()].includes(parentSessionId)) {
      this.retries.delete(parentSessionId)
      this.quietRetries.delete(parentSessionId)
      clearTimeout(this.timers.get(parentSessionId))
      this.timers.delete(parentSessionId)
    }
    const previous = this.checking.get(parentSessionId)
    if (previous && !startup && this.startingUp.has(parentSessionId)) return previous.then(() => this.recover(parentSessionId, false, recheck))
    if (previous) return previous
    if (startup) this.startingUp.add(parentSessionId)
    const checking = this.reconcileAdmitted(parentSessionId, startup, recheck).finally(() => {
      this.checking.delete(parentSessionId)
      this.startingUp.delete(parentSessionId)
    })
    this.checking.set(parentSessionId, checking)
    return checking
  }

  private async reconcileAdmitted(parentSessionId: string, startup: boolean, recheck: boolean): Promise<void> {
    using ownerWork = this.deps.reserveOwnerWork?.()
    try {
      await this.reconcile(parentSessionId, startup, recheck)
    } catch (error) {
      if (!(error instanceof Error)) throw error
      log("[background-agent] Could not reconcile durable run notices:", { parentSessionId, error: error.message })
      this.retry(parentSessionId, startup)
    }
  }

  /** A startup pass is retried as a startup pass, so its retry never takes in records from before adoption. */
  private retry(parentSessionId: string, startup: boolean): void {
    if (startup) this.scheduleStartup(parentSessionId)
    else this.schedule(parentSessionId)
  }

  /** A startup pass need not: nothing is undone before a person writes, and that starts the checks. */
  private retryQuiet(parentSessionId: string, startup: boolean): void {
    if (!startup) this.schedule(parentSessionId, false, this.quietRetries)
  }

  private scheduleStartup(parentSessionId: string, extra = false): void {
    if (this.closed || this.startupTimers.has(parentSessionId)) return
    const attempts = this.startupRetries.get(parentSessionId) ?? 0
    if (attempts >= RUN_ADOPTION_RETRIES && !extra) {
      log("[background-agent] Left recorded runs to parent activity after startup retries:", { parentSessionId, attempts })
      return
    }
    try {
      using ownerWork = this.deps.reserveOwnerWork?.()
      this.startupRetries.set(parentSessionId, Math.min(attempts + 1, RUN_ADOPTION_RETRIES))
      const timer = setTimeout(() => {
        this.startupTimers.delete(parentSessionId)
        void this.startup(parentSessionId, true).catch((error: unknown) => this.logDeferredRecovery(parentSessionId, error))
      }, RETRY_MS)
      timer.unref?.()
      this.startupTimers.set(parentSessionId, timer)
    } catch (error) {
      this.logDeferredRecovery(parentSessionId, error)
    }
  }

  private schedule(parentSessionId: string, extra = false, retries = this.retries): void {
    if (this.closed || this.timers.has(parentSessionId)) return
    const attempts = retries.get(parentSessionId) ?? 0
    if (attempts >= MAX_RECOVERY_RETRIES && !extra && ![...this.holds.values()].some((hold) => hold.sessionID === parentSessionId)) return
    try {
      using ownerWork = this.deps.reserveOwnerWork?.()
      retries.set(parentSessionId, Math.min(attempts + 1, MAX_RECOVERY_RETRIES))
      const timer = setTimeout(() => {
        this.timers.delete(parentSessionId)
        void this.recover(parentSessionId, false, true).catch((error: unknown) => this.logDeferredRecovery(parentSessionId, error))
      }, extra || attempts < MAX_RECOVERY_RETRIES ? RETRY_MS : 60_000)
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

  // At start only records written by an adopting owner count: an older one may describe a child whose result its
  // parent already had, and stays with the recovery parent activity starts, as before. A startup pass also follows
  // the notices it claimed itself until they are delivered.
  private records(parentSessionId: string, startup: boolean): TaskRunRecord[] {
    return this.store.list(parentSessionId).filter((record) => record.directory === this.deps.directory &&
      (!startup || (record.adoptAtStart === true && (!this.local.has(record.runId) || this.recovered.has(record.runId)))))
  }

  private isOwed(record: TaskRunRecord): boolean {
    return this.deps.owesRun?.(record.parentSessionId, record.runId) ?? this.deps.hasPendingWake(record.parentSessionId)
  }

  /** What a pass decides from besides the history. */
  private passState(parentSessionId: string, records: readonly TaskRunRecord[]): string {
    return [this.deps.hasPendingWake(parentSessionId),
      ...records.map((record) => `${record.runId} ${record.terminal !== undefined} ${this.local.has(record.runId)} ${this.isOwed(record)}`).sort()].join("\n")
  }

  private async reconcile(parentSessionId: string, startup: boolean, recheck: boolean): Promise<void> {
    const all = this.records(parentSessionId, startup)
    if (all.length === 0) {
      if (startup) this.startupRetries.delete(parentSessionId)
      else {
        this.retries.delete(parentSessionId)
        this.quietRetries.delete(parentSessionId)
      }
      return
    }
    // An earlier owner's runs are left alone while the parent is archived or at home on another machine: its home delivers them.
    const inherited = (record: TaskRunRecord) => !this.local.has(record.runId) || this.recovered.has(record.runId)
    const parent = all.some(inherited) ? await this.parentAvailable(parentSessionId) : "available"
    if (parent === "unknown") this.retry(parentSessionId, startup)
    const records = parent === "available" || parent === "undo-pending" ? all : all.filter((record) => !inherited(record))
    if (records.length === 0) return
    const hasPendingWake = this.deps.hasPendingWake(parentSessionId)
    if (hasPendingWake && !records.some(inherited)) {
      this.retry(parentSessionId, startup)
      return
    }
    const state = this.passState(parentSessionId, all)
    const unchanged = startup ? this.unchanged?.startup : this.unchanged?.activity
    if (recheck && unchanged?.isUnchanged(parentSessionId, state)) {
      if (this.onlyQuiet.has(parentSessionId)) this.retryQuiet(parentSessionId, startup)
      else this.retry(parentSessionId, startup)
      return
    }
    this.onlyQuiet.delete(parentSessionId)
    // A step that failed, or that waits for something other than the history, is tried again by the next pass.
    let unfinished = parent === "unknown"
    /** Whose run it is now; undefined while this pass can do nothing for it, whatever the history says. */
    const ownerNow = async (record: TaskRunRecord): Promise<"this process" | "stopped" | "working" | undefined> => {
      if (this.local.has(record.runId)) {
        if (!record.terminal) return undefined
        if (!hasPendingWake || this.recovered.has(record.runId)) return "this process"
        this.retry(parentSessionId, startup)
        return undefined
      }
      const previous = await this.previousOwner(record)
      // Only an owner start adopts; recovery that parent activity starts waits for the child to stop, as before.
      if (previous === "stopped" || (previous === "working" && startup && this.deps.adopt)) return previous
      // An owner that is only going away looks live too, and a startup pass has no parent activity to look again.
      if (!startup || previous !== "working") this.retry(parentSessionId, startup)
      unfinished = true
      return undefined
    }
    // Runs left alone must not decide how far back the parent is read: one waited 75 hours for its paused child, and
    // every prompt read the parent back to its start.
    const actionable: TaskRunRecord[] = []
    for (const record of records) {
      if (this.closed) return
      if (await ownerNow(record)) actionable.push(record)
    }
    if (this.closed || actionable.length === 0) return
    // A run left alone before the read may be free after it. Past the retry limit no timer looks again, so such a run
    // gets one extra pass per owner, which then reads as far back as it needs.
    const lookAgain = async (): Promise<void> => {
      const timers = startup ? this.startupTimers : this.timers
      for (const record of records) {
        if (this.closed || timers.has(parentSessionId)) return
        if (actionable.includes(record) || this.extraPasses.get(record.runId) === record.owner.id || !(await ownerNow(record))) continue
        this.extraPasses.set(record.runId, record.owner.id)
        if (startup) this.scheduleStartup(parentSessionId, true)
        else this.schedule(parentSessionId, true)
      }
    }
    const revision = unchanged?.beforeRead(parentSessionId)
    // Also taken before the read: a result stored and settled while it runs is missing from this history, not undelivered.
    const owedBefore = new Set(actionable.filter((record) => this.isOwed(record)).map(({ runId }) => runId))
    const undelivered = (record: TaskRunRecord) => !owedBefore.has(record.runId) && !this.isOwed(record)
    let retryAt = Infinity
    const oldResults: OldResult[] = []
    const looks: AnalysisResult[] = []
    const history = await readParentWakeSessionMessages(this.deps.client, { sessionID: parentSessionId,
      directory: this.deps.directory, scanOlder: true, since: historyFloorFromRunStarts(actionable.map((record) => record.startedAt)) })
    if (this.closed) return
    if (!history) {
      this.retry(parentSessionId, startup)
      await lookAgain()
      return
    }
    const stoppedAt = personStoppedAt(parentSessionId, history.messages)
    const isFromBeforeStop = (messageID: string) => stoppedAt !== undefined &&
      history.messages.some((row) => (row.info?.id ?? row.id) === messageID && (getParentWakeMessageCreatedAt(row) ?? 0) <= stoppedAt)
    const storedResults = findStoredResults(parentSessionId, new Set(actionable.map(({ runId }) => runId)), history.messages)
    const compactedAt = lastCompactionIndex(history.messages)
    let unreadQuiet = false
    for (const record of actionable) {
      if (this.closed) return
      // Asked again, because a child may have started a turn, or another process taken the run, during the read.
      const owner = await ownerNow(record)
      if (!owner) continue
      if (this.closed) return
      const terminal = record.terminal ?? { notification: interruptedNotice(record), shouldReply: record.resultWake !== "queue" }
      if (owner === "working") {
        unfinished = true
        const claimedRun = await this.store.claim(record, await this.deps.ownerIdentity())
        if (this.closed) return
        if (!claimedRun) {
          this.retry(parentSessionId, startup)
          continue
        }
        this.local.add(record.runId)
        if (await this.adopt(record)) continue
        // Claimed but not tracked: its parent hears it was interrupted rather than nothing at all.
        const claimed = this.store.read(parentSessionId, record.runId)
        if (!claimed) continue
        this.store.write({ ...claimed, terminal: claimed.terminal ?? terminal })
        this.recovered.add(record.runId)
      } else if (owner === "stopped") {
        const claimed = await this.store.claim(record, { ...await this.deps.ownerIdentity(), terminal })
        if (this.closed) return
        if (!claimed) {
          unfinished = true
          this.retry(parentSessionId, startup)
          continue
        }
        this.local.add(record.runId)
        this.recovered.add(record.runId)
        if (record.analysis && !record.terminal) await this.stopLook(record)
      }
      const stored = storedResults.get(record.runId)
      if (stored?.kind === "legacy-group") {
        this.hold(record, terminal.notification, "legacy-group-admission-unverified")
        this.retry(parentSessionId, startup)
        continue
      }
      const notice = stored?.notice ?? terminal.notification
      const recovered = this.recovered.has(record.runId)
      const lastActive = recovered ? await this.childLastActive(record) : Date.now()
      if (lastActive === undefined) {
        unfinished = true
        this.hold(record, notice, "child-history-unavailable")
        this.retry(parentSessionId, startup)
        continue
      }
      const old = Date.now() - lastActive > OLD_RESULT_AGE_MS
      const wantsReply = terminal.shouldReply && !old
      const input = { sessionID: parentSessionId, notice, history, wantsReply, noReply: !wantsReply, tracked: false,
        holdReminders: stoppedAt !== undefined, sightings: this.deps.sightings }
      const ordinary = reconcileRunNotice(input)
      if (old && ordinary.kind !== "held") {
        // Storing a message makes a pending undo final, so an old result waits until the undo is taken back or made.
        const standing = ordinary.kind === "settled" ? oldResultStanding(parentSessionId, record.runId, history, notice) : undefined
        if (parent === "undo-pending" || standing === "unknown") {
          this.hold(record, notice, standing === "unknown" ? "receipt-history-incomplete" : "parent-undo-pending")
          if (standing === "unknown") unfinished = true
        } else if (standing !== undefined && standing !== "unseen") {
          log("[background-agent] Settled an old result without a turn:", { parentSessionID: parentSessionId,
            childSessionID: record.childSessionId, runID: record.runId, reason: standing, record: true })
          this.deps.settleReceipts?.(parentSessionId, notice)
          this.discard(record)
          continue
        } else {
          this.holds.delete(record.runId)
          // One already on its way needs no new read: the pass state changes once it is delivered or dropped.
          if (undelivered(record)) {
            unfinished = true
            oldResults.push({ notice, storedBefore: standing === "unseen", finishedAt: lastActive,
              result: { taskId: record.taskId, runId: record.runId, sessionId: record.childSessionId,
                title: record.description, at: lastActive } })
          }
        }
        this.retry(parentSessionId, startup)
        continue
      }
      const displaced = recovered && !old && ordinary.kind === "held" && ordinary.unansweredMessageID !== undefined &&
        this.resumed.get(record.runId) !== ordinary.unansweredMessageID && !isOnlyUnreadWake(history.messages, ordinary.unansweredMessageID)
      const decision = displaced ? reconcileRunNotice({ ...input, recoverDisplaced: true }) : ordinary
      const storedAt = stored?.at ?? record.startedAt
      // After a compaction no later answer shows that the result was read, so its record would stay for the whole day.
      const compacted = stored !== undefined && stored.index < compactedAt
      if (decision.kind === "settled" && decision.unread && !compacted && Date.now() - storedAt <= OLD_RESULT_AGE_MS) {
        // Nothing is owed, but an undo can still take it back before a turn has read it.
        this.holds.delete(record.runId)
        this.letGo(parentSessionId, [record.runId])
        unreadQuiet = true
        continue
      }
      if (decision.kind === "settled") {
        this.deps.settleReceipts?.(parentSessionId, notice)
        this.discard(record)
        continue
      }
      if (decision.kind === "held" && decision.retryAt !== undefined) retryAt = Math.min(retryAt, decision.retryAt)
      if (decision.kind === "held" && recovered) {
        this.hold(record, notice, decision.reason)
        const messageID = decision.unansweredMessageID
        if (messageID && !old && !isFromBeforeStop(messageID) && this.resumed.get(record.runId) !== messageID && isOnlyUnreadWake(history.messages, messageID)) {
          if (await resumeStoredParentWake(this.deps.client, { sessionID: parentSessionId, directory: this.deps.directory, messageID })) {
            this.resumed.set(record.runId, messageID)
          } else unfinished = true
        }
      }
      if (decision.kind === "send" && (displaced || (undelivered(record) && (recovered || this.letGoRuns.has(record.runId) || decision.part.text !== shownNotice(notice))))) {
        this.holds.delete(record.runId)
        unfinished = true
        if (record.analysis && !stored) looks.push({ record, notice, wantsReply })
        else await this.deps.queue(parentSessionId, notice, wantsReply,
          displaced || decision.part.text !== shownNotice(notice) ? true : undefined, this.letGoRuns.has(record.runId) ? true : undefined)
      }
      this.retry(parentSessionId, startup)
    }
    await this.queueLooks(parentSessionId, looks, records)
    await this.queueOldResults(parentSessionId, oldResults)
    await lookAgain()
    // Anything else that still has to be followed has armed the timer by now.
    if (unreadQuiet && !(startup ? this.startupTimers : this.timers).has(parentSessionId)) {
      this.onlyQuiet.add(parentSessionId)
      this.retryQuiet(parentSessionId, startup)
    }
    if (revision !== undefined && history.complete && !unfinished && state === this.passState(parentSessionId, this.records(parentSessionId, startup))) {
      unchanged?.checked(parentSessionId, revision, state, retryAt)
    }
  }

  /** One notice per `look_at` call, once this pass has every look of it that is left; until then the next pass tries again. */
  private async queueLooks(parentSessionId: string, looks: readonly AnalysisResult[], records: readonly TaskRunRecord[]): Promise<void> {
    for (const [group, members] of Map.groupBy(looks, ({ record }) => record.analysis?.group)) {
      if (this.closed) return
      if (members.length < records.filter(({ analysis }) => analysis?.group === group).length) continue
      const analysis = { of: members.length, missing: [], ...members[0]?.record.analysis }
      await this.deps.queue(parentSessionId, mergeAnalysisNotices(members.map(({ notice }) => notice), analysis), members.some(({ wantsReply }) => wantsReply),
        undefined, members.some(({ record }) => this.letGoRuns.has(record.runId)) ? true : undefined)
    }
  }

  /** Nobody waits for a look whose owner is gone, and nothing would end it: its time limit went with the owner. */
  private async stopLook({ childSessionId, childDirectory, directory }: TaskRunRecord): Promise<void> {
    if (!childSessionId) return
    try {
      await this.deps.client.session.abort({ path: { id: childSessionId }, query: { directory: childDirectory ?? directory } })
    } catch (error) {
      log("[background-agent] Could not stop a look of an earlier process:", { childSessionId, error: String(error) })
    }
  }

  private async queueOldResults(parentSessionId: string, old: readonly OldResult[]): Promise<void> {
    if (this.closed) return
    // A notice already in the history cannot be stored under its key again, so those results always go into the list.
    const listed = old.length > MAX_SEPARATE_OLD_RESULTS ? old : old.filter(({ storedBefore }) => storedBefore)
    const results = [...listed].sort((a, b) => a.finishedAt - b.finishedAt || a.result.runId.localeCompare(b.result.runId)).map(({ result }) => result)
    const notices = old.filter((result) => !listed.includes(result)).map(({ notice }) => notice)
    for (const notice of [...notices, ...(results.length > 0 ? [buildOldResultsNotificationText(results)] : [])]) await this.deps.queue(parentSessionId, notice, false)
  }

  /**
   * The end of the child's last message, or undefined while the next pass should try the read again. A child that stays
   * unreadable counts from its run's start, so it never wakes the parent late.
   */
  private async childLastActive(record: TaskRunRecord): Promise<number | undefined> {
    const known = this.lastActive.get(record.runId)
    if (known !== undefined) return known
    let lastActive = record.startedAt
    // A run that started within the day cannot have ended before it.
    if (record.childSessionId && Date.now() - record.startedAt > OLD_RESULT_AGE_MS) {
      const history = await readParentWakeSessionMessages(this.deps.client, { sessionID: record.childSessionId,
        directory: record.childDirectory ?? record.directory, limit: 1 })
      if (!history) {
        const failed = (this.failedChildReads.get(record.runId) ?? 0) + 1
        this.failedChildReads.set(record.runId, failed)
        if (failed < MAX_CHILD_READS) return undefined
      }
      const time = history?.messages.at(-1)?.info?.time
      const ended = time?.completed ?? time?.created
      if (typeof ended === "number" && Number.isFinite(ended)) lastActive = Math.max(lastActive, ended)
    }
    this.lastActive.set(record.runId, lastActive)
    return lastActive
  }

  private hold(record: TaskRunRecord, notice: string, reason: string): void {
    this.holds.set(record.runId, { sessionID: record.parentSessionId, queuedAt: record.startedAt,
      notifications: [notice], holdReason: reason, holds: [{ notice, reason }] })
  }

  private async adopt(record: TaskRunRecord): Promise<boolean> {
    try {
      return (await this.deps.adopt?.(record)) === true
    } catch (error) {
      if (!(error instanceof Error)) throw error
      log("[background-agent] Could not adopt a recorded background run:", { runId: record.runId, error: error.message })
      return false
    }
  }

  /** "gone" only for a parent the engine says is missing, archived or at home on another machine; any other failed read may succeed next time. */
  private async parentAvailable(parentSessionId: string): Promise<"available" | "undo-pending" | "gone" | "unknown"> {
    const response = await this.deps.client.session.get({ path: { id: parentSessionId }, query: { directory: this.deps.directory } })
    if (response.error) return response.response?.status === 404 ? "gone" : "unknown"
    const parent = PARENT.safeParse(response.data)
    if (!parent.success || parent.data.id !== parentSessionId) return "unknown"
    if (parent.data.time?.archived !== undefined) return "gone"
    const machine = process.env.VIBETERM_MACHINE_ID
    const home = HOME.safeParse(parent.data.metadata)
    if (machine && home.success && home.data.vibeterm.lastExecution.machineId !== machine) return "gone"
    return parent.data.revert == null ? "available" : "undo-pending"
  }

  /**
   * "live" unless the run's owner, and its child's owner, are proven dead: an owner on another machine never is. Then
   * "working" while the child runs or waits in a pause, "stopped" once it is idle or gone. A look is
   * always "stopped": its answer is cheap to get again, and nobody would hold it to its time limit.
   */
  private async previousOwner(record: TaskRunRecord): Promise<PreviousOwner> {
    const previousOwner = await probeTaskOwner({
      ...record,
      sessionId: record.childSessionId ?? record.runId,
      generation: record.runId,
    })
    if (previousOwner !== "dead") return "live"
    if (record.terminal || !record.childSessionId) return "stopped"
    const child = this.owners.read(record.childSessionId)
    if (child) {
      const childOwner = await probeTaskOwner({ ...child, recordedAt: statSync(this.owners.path(child.sessionId)).mtimeMs })
      if (childOwner !== "dead") return "live"
    }
    const directory = record.childDirectory ?? record.directory
    const response = await this.deps.client.session.status({ query: { directory } })
    if (response.error) return "unknown"
    const statuses = STATUS.safeParse(response.data)
    if (!statuses.success) return "unknown"
    const status = statuses.data[record.childSessionId]
    if (status === undefined || status.type === "interrupted") return "stopped"
    return record.analysis || (status.type === "idle" && status.paused === undefined) ? "stopped" : "working"
  }

  close(): void {
    this.closed = true
    for (const timer of [...this.timers.values(), ...this.startupTimers.values()]) clearTimeout(timer)
    this.timers.clear()
    this.startupTimers.clear()
  }
}

type StoredResult = { readonly kind: "keyed"; readonly notice: string; readonly at?: number; readonly index: number } | { readonly kind: "legacy-group" }

/** Where the results of these runs are stored, from one walk through the history. */
function findStoredResults(sessionID: string, runIDs: ReadonlySet<string>, history: readonly ParentWakeSessionMessage[]): ReadonlyMap<string, StoredResult> {
  const found = new Map<string, StoredResult>()
  for (const [index, message] of history.entries()) {
    if ((message.info?.role ?? message.role) !== "user") continue
    for (const part of message.parts ?? []) {
      if (part.type !== "text" || !part.text) continue
      const notice = storedNotice(part)
      const wanted = terminalRunIDs(notice).filter((runID) => runIDs.has(runID) && found.get(runID)?.kind !== "keyed")
      if (wanted.length === 0) continue
      const isKeyed = identifyRunWakePart(sessionID, notice).key === part.metadata?.omoParentWake
      const isLegacyGroup = part.metadata?.omoParentWake === undefined && isSyntheticOrInternalTextPart(part) &&
        /^<system-reminder>\r?\n\[BACKGROUND TASK GROUP COMPLETE\]/.test(notice)
      for (const runID of wanted) {
        if (isKeyed) found.set(runID, { kind: "keyed", notice, at: getParentWakeMessageCreatedAt(message), index })
        else if (isLegacyGroup) found.set(runID, { kind: "legacy-group" })
      }
    }
  }
  return found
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
      analysis: record.analysis,
    },
    duration: formatDuration(new Date(record.startedAt)),
    statusText: "INTERRUPTED",
    allComplete: true,
    remainingCount: 0,
  })
}
