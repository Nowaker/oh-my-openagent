import { createHash } from "node:crypto"
import { isTerminalNoReplyUserMessage, log } from "../../shared"
import {
  isSessionActive as isOpenCodeSessionActive,
  settleAfterSessionIdle,
} from "../../hooks/shared/session-idle-settle"
import { personStoppedAt, readPersonStoppedAt } from "../../hooks/shared/last-turn-messages"
import { isFailureParentWake, isRedundantParentWake, noticeWantsReply, type PendingParentWake } from "./parent-wake-dedupe"
import type { ParentWakeDispatchedTracker } from "./parent-wake-dispatched-tracker"
import type { ParentWakePendingQueue } from "./parent-wake-pending-queue"
import { noticesBeforeStop } from "./parent-wake-person-stop"
import { sendParentWakePrompt } from "./parent-wake-prompt-dispatch"
import { readSessionRoute } from "./parent-wake-current-route"
import { latestTurnHasEnded } from "./parent-wake-history-state"
import { isNoticeStored, type ToolWaitDeferralDecision } from "./parent-wake-session-history"
import type { ParentWakeSessionInspector } from "./parent-wake-session-inspector"
import type { ParentWakeHistory, ParentWakeSessionMessage } from "./parent-wake-session-message"
import type { ParentWakeNotifierDeps } from "./parent-wake-notifier-types"
import { UnchangedHistory } from "./parent-wake-history-changes"
import type { ParentReceiptHistory } from "./parent-receipt-history"
import { isRunWakeNotice } from "./parent-wake-run-notice"
import { reconcileRunNotice } from "./parent-wake-run-dispatch"
import type { NoticeSightings } from "./notice-sightings"

type ParentWakeFlushRunnerDeps = {
  readonly notifierDeps: ParentWakeNotifierDeps
  readonly pendingQueue: ParentWakePendingQueue
  readonly dispatchedTracker: ParentWakeDispatchedTracker
  readonly sessionInspector: ParentWakeSessionInspector
  readonly receiptHistory: ParentReceiptHistory
  readonly sightings: NoticeSightings
  readonly reconcileReceipts: (sessionID: string) => Promise<void>
  readonly isOpen: () => boolean
  readonly busyParentWakeDelayMs?: number
  readonly retryMs: number
  readonly toolCallDeferMaxMs: number
}

const PENDING_PARENT_WAKE_MAX_ACTIVE_DEFER_MS = 60_000
/**
 * The longest default retry of a hold that has not changed since the last check. Idle m4max tabs rechecked wakes held
 * as `admitted-awaiting-consumption` every second for days (2026-12-18): two status reads and a history read per
 * check, 15-25% of a core per tab. The parent's own transitions still check at once (its idle flush, a new notice, a
 * requeued wake); this bounds how late a missed transition is noticed. A wake's deadlines are never passed.
 */
const HELD_RETRY_MAX_MS = 30_000

function readOnce<T>(read: () => Promise<T>): () => Promise<T> {
  let started: Promise<T> | undefined
  return () => (started ??= read())
}

function fingerprint(message: ParentWakeSessionMessage | undefined): string {
  return createHash("sha256").update(JSON.stringify(message ?? null)).digest("hex")
}

export class ParentWakeFlushRunner {
  private readonly holdReasons = new Map<string, string>()
  private readonly noticeHolds = new Map<string, Map<string, string>>()
  /** How many times in a row the wake was held for its hold reason since it last changed. */
  private readonly holdCounts = new Map<string, number>()
  private readonly heldRetries = new Map<string, { readonly reason: string; readonly delayMs: number }>()
  private readonly unchangedHistory?: UnchangedHistory
  /** The parent's newest message at the last check that held everything. */
  private readonly newestMessages = new Map<string, string>()

  constructor(private readonly deps: ParentWakeFlushRunnerDeps) {
    this.unchangedHistory = deps.notifierDeps.historyChanges && new UnchangedHistory(deps.notifierDeps.historyChanges)
  }

  holdReason(sessionID: string): string | undefined {
    return this.holdReasons.get(sessionID)
  }

  /** Whether the wake was held for this reason at least twice in a row, unchanged. */
  heldRepeatedly(sessionID: string, reason: string): boolean {
    return this.holdReasons.get(sessionID) === reason && (this.holdCounts.get(sessionID) ?? 0) >= 2
  }

  noticeHoldReason(sessionID: string, notice: string): string | undefined {
    return this.noticeHolds.get(sessionID)?.get(notice)
  }

  /** `recheck` marks a flush a timer starts: it may skip the read of a history that has not changed. */
  async flushPendingParentWake(sessionID: string, recheck = false): Promise<void> {
    if (!this.deps.isOpen()) return
    const { isOutdatedNotice } = this.deps.notifierDeps
    const pendingWake = this.deps.pendingQueue.getWake(sessionID)
    if (pendingWake && isOutdatedNotice) this.dropNotices(sessionID, pendingWake, pendingWake.notifications.filter(isOutdatedNotice))
    if (!this.deps.pendingQueue.hasWake(sessionID)) {
      this.forgetHolds(sessionID)
      this.newestMessages.delete(sessionID)
      this.clearPendingParentWakeTimer(sessionID)
      await this.deps.reconcileReceipts(sessionID)
      if (!this.deps.pendingQueue.hasWake(sessionID)) return
    }

    const sessionActive = await this.isSessionActive(sessionID)
    this.clearPendingParentWakeTimer(sessionID)
    if (!sessionActive) {
      await settleAfterSessionIdle()

      if (await this.isSessionActive(sessionID)) {
        this.reportHold(sessionID, "parent-active")
        this.schedulePendingParentWakeFlush(sessionID)
        log("[background-agent] Deferred parent wake because parent session became active after idle settle:", {
          sessionID,
        })
        return
      }
    }

    const latestWake = this.deps.pendingQueue.getWake(sessionID)
    if (!latestWake) {
      return
    }
    // Read on first use: a flush that only defers and reschedules, about once a second while the parent is busy,
    // must not page the parent's history.
    let revision: number | undefined
    const receiptHistory = latestWake.notifications.some(isRunWakeNotice) || latestWake.keyedNotices?.length
      ? readOnce(() => {
        revision = this.unchangedHistory?.beforeRead(sessionID)
        return this.deps.receiptHistory.readForWake(sessionID, latestWake, (messages) => latestWake.notifications.every((notice) =>
          reconcileRunNotice({ sessionID, notice, history: { messages, complete: false }, wantsReply: noticeWantsReply(latestWake, notice),
            noReply: !noticeWantsReply(latestWake, notice), tracked: false, sightings: this.deps.sightings }).kind === "settled"))
      })
      : undefined
    if (await this.dropAdmittedWakeConsumedByParent(sessionID, latestWake)) {
      return
    }
    const emptyAssistantTurnRetry = latestWake.allowEmptyAssistantTurnRetry === true
    // A kept reply's notice already sits in the running turn, which reads it at its next step; the reply is owed only
    // if that turn ends without reading it, so it waits for idle instead of being forced into the busy turn.
    const forceDispatchAfterActiveDefer =
      sessionActive &&
      latestWake.noReplyAdmittedAt === undefined &&
      !latestWake.displacedNotices?.length &&
      this.shouldForceDispatchAfterActiveDefer(latestWake)
    if (sessionActive && !forceDispatchAfterActiveDefer) {
      this.reportHold(sessionID, "parent-active")
      this.schedulePendingParentWakeFlush(sessionID)
      log("[background-agent] Deferred parent wake because parent session is active:", {
        sessionID,
      })
      return
    }

    const readHistory = receiptHistory ?? readOnce(() => this.deps.sessionInspector.loadMessages(sessionID))
    // Fresh activity can mean that the idle status is stale and a turn still runs, which a stored notice then reaches.
    // When the history shows that turn's end, its own or a person's Stop, there is none, and the notice goes out once,
    // with the turn it starts.
    if (!forceDispatchAfterActiveDefer && this.hasRecentParentSessionActivity(sessionID) &&
      !latestTurnHasEnded((await receiptHistory?.())?.messages ?? []) &&
      !this.holdNoticesFromBeforeStop(sessionID, latestWake, (await readHistory())?.messages ?? [])) {
      if (this.deps.pendingQueue.getWake(sessionID) !== latestWake) return
      if (this.deferReplyWakeWhileUnsafe(sessionID, latestWake)) {
        return
      }
      await this.sendParentWakePrompt(sessionID, latestWake, {
        receiptHistory,
        emptyAssistantTurnRetry: false,
        toolWaitDecision: { defer: false, skipPromptGateToolStateCheck: true },
        forceNoReply: true,
        retainPendingWake: latestWake.shouldReply,
      })
      log("[background-agent] Recorded admit-only parent wake because parent session activity is still fresh:", {
        sessionID,
      })
      if (latestWake.shouldReply) {
        this.schedulePendingParentWakeFlush(sessionID)
      }
      return
    }

    if (recheck && await this.stillHeld(sessionID, latestWake, sessionActive)) {
      this.schedulePendingParentWakeFlush(sessionID)
      return
    }

    const history = readHistory()
    // A running turn is not the one a person ended, though its first step may not be stored yet.
    if (!sessionActive) this.holdNoticesFromBeforeStop(sessionID, latestWake, (await history)?.messages ?? [])
    if (this.deps.pendingQueue.getWake(sessionID) !== latestWake) return

    const toolWaitDecision = await this.deps.sessionInspector.shouldDeferForHistory(sessionID, latestWake, history)
    if (toolWaitDecision.defer) {
      if (this.deferReplyWakeWhileUnsafe(sessionID, latestWake)) {
        return
      }
      await this.sendParentWakePrompt(sessionID, latestWake, {
        receiptHistory,
        emptyAssistantTurnRetry,
        toolWaitDecision: { ...toolWaitDecision, skipPromptGateToolStateCheck: true },
        forceNoReply: true,
        retainPendingWake: latestWake.shouldReply,
      })
      return
    }

    if (await this.deps.sessionInspector.isUserMessageInProgress(sessionID, receiptHistory?.())) {
      // The user just sent a new message into the parent session. Starting a
      // reply-producing parent-wake right now would race their prompt and, on Electron-hosted
      // OpenCode (macOS arm64), has been observed to crash the sidecar via
      // @parcel/watcher TSFN callbacks firing into a torn-down JS env.
      // Store the wake as noReply so the user's own turn can consume it without
      // forking another assistant turn. See issue #4120.
      if (this.deferReplyWakeWhileUnsafe(sessionID, latestWake)) {
        return
      }
      await this.sendParentWakePrompt(sessionID, latestWake, {
        receiptHistory,
        emptyAssistantTurnRetry,
        toolWaitDecision: { defer: false, skipPromptGateToolStateCheck: true },
        forceNoReply: true,
        retainPendingWake: latestWake.shouldReply,
      })
      log("[background-agent] Recorded admit-only parent wake because user message just arrived:", {
        sessionID,
      })
      return
    }

    const finalToolWaitDecision = await this.confirmParentWakeStillSafeForReply(sessionID, latestWake, toolWaitDecision)
    if (finalToolWaitDecision.defer) {
      if (this.deferReplyWakeWhileUnsafe(sessionID, latestWake)) {
        return
      }
      await this.sendParentWakePrompt(sessionID, latestWake, {
        receiptHistory,
        emptyAssistantTurnRetry,
        toolWaitDecision: { ...finalToolWaitDecision, skipPromptGateToolStateCheck: true },
        forceNoReply: true,
        retainPendingWake: latestWake.shouldReply,
      })
      log("[background-agent] Recorded admit-only parent wake because parent session history became unsafe:", {
        sessionID,
      })
      return
    }

    const dispatchedWake = this.deps.dispatchedTracker.getWake(sessionID)
    if (dispatchedWake && isRedundantParentWake(latestWake, dispatchedWake)) {
      this.deps.pendingQueue.deleteWake(sessionID)
      log("[background-agent] Suppressed duplicate parent wake already dispatched:", { sessionID })
      return
    }

    await this.sendParentWakePrompt(sessionID, latestWake, {
      receiptHistory,
      emptyAssistantTurnRetry,
      toolWaitDecision: finalToolWaitDecision,
      reportAllHeld: ({ history, held, retryAt }) => {
        if (retryAt !== undefined) this.deps.receiptHistory.allowLook(sessionID, latestWake, retryAt)
        const pending = this.deps.pendingQueue.getWake(sessionID)
        // A notice queued during the dispatch has not been checked yet.
        if (revision === undefined || !history.complete || !pending || pending.shouldReply !== latestWake.shouldReply ||
          !pending.notifications.every((notice) => held.includes(notice))) return
        this.newestMessages.set(sessionID, fingerprint(history.messages.at(-1)))
        this.unchangedHistory?.checked(sessionID, revision, this.heldState(sessionID, pending), retryAt)
      },
      ...(forceDispatchAfterActiveDefer ? { skipPromptGateStatusCheck: true } : {}),
    })
    if (forceDispatchAfterActiveDefer) {
      log("[background-agent] Sent parent wake after active-session defer ceiling:", {
        sessionID,
        queuedAgeMs: this.getQueuedAgeMs(latestWake),
      })
    }
  }

  schedulePendingParentWakeFlush(sessionID: string, delayMs?: number): void {
    if (!this.deps.isOpen()) return
    const armed = this.deps.pendingQueue.getTimers().has(sessionID)
    const delay = delayMs ?? (armed ? undefined : this.heldRetryDelay(sessionID))
    const reason = this.holdReasons.get(sessionID)
    // A failed reply's back-off can last an hour; a new notice must be able to bring it forward (resetHeldRetry).
    if (!armed && delayMs !== undefined && delayMs > this.deps.retryMs && reason) this.heldRetries.set(sessionID, { reason, delayMs })
    this.deps.pendingQueue.scheduleFlush(
      sessionID,
      async () => {
        try {
          await this.flushPendingParentWake(sessionID, true)
        } finally {
          this.deps.notifierDeps.onScheduledFlushSettled?.(sessionID)
        }
      },
      delay,
    )
  }

  /** Something changed for this parent's wake: the back-off starts over, and a long armed retry comes forward. */
  resetHeldRetry(sessionID: string): void {
    this.holdCounts.delete(sessionID)
    const held = this.heldRetries.get(sessionID)
    this.heldRetries.delete(sessionID)
    if (!held || held.delayMs <= this.deps.retryMs || !this.deps.pendingQueue.getTimers().has(sessionID)) return
    this.clearPendingParentWakeTimer(sessionID)
    this.schedulePendingParentWakeFlush(sessionID)
  }

  // Doubles while the same hold repeats; a different hold, or none, starts again from the default delay.
  private heldRetryDelay(sessionID: string): number | undefined {
    const reason = this.holdReasons.get(sessionID)
    if (!reason) {
      this.heldRetries.delete(sessionID)
      return undefined
    }
    const previous = this.heldRetries.get(sessionID)
    const delayMs = previous?.reason === reason ? Math.min(previous.delayMs * 2, HELD_RETRY_MAX_MS) : this.deps.retryMs
    this.heldRetries.set(sessionID, { reason, delayMs })
    const deadline = this.nextDeadlineMs(sessionID)
    return deadline === undefined ? delayMs : Math.min(delayMs, Math.max(this.deps.retryMs, deadline))
  }

  // Time left until the wake's next deadline: the forced dispatch into a busy parent, or the end of a tool-call deferral.
  private nextDeadlineMs(sessionID: string): number | undefined {
    const wake = this.deps.pendingQueue.getWake(sessionID)
    if (!wake) return undefined
    const now = Date.now()
    const ceiling = this.deps.busyParentWakeDelayMs ?? PENDING_PARENT_WAKE_MAX_ACTIVE_DEFER_MS
    const remaining = [
      wake.queuedAt !== undefined && wake.noReplyAdmittedAt === undefined ? wake.queuedAt + ceiling - now : undefined,
      wake.toolCallDeferralStartedAt !== undefined ? wake.toolCallDeferralStartedAt + this.deps.toolCallDeferMaxMs - now : undefined,
    ].filter((ms): ms is number => ms !== undefined && ms > 0)
    return remaining.length > 0 ? Math.min(...remaining) : undefined
  }

  // Reply-required wakes must never be consumed by an admit-only noReply
  // dispatch (issues #4874/#5086): failure wakes stay queued until the parent
  // is safe, and an already-admitted final wake is not re-admitted while the
  // parent remains unsafe.
  private deferReplyWakeWhileUnsafe(sessionID: string, latestWake: PendingParentWake): boolean {
    if (isFailureParentWake(latestWake)) {
      this.reportHold(sessionID, "parent-unsafe-for-reply")
      this.schedulePendingParentWakeFlush(sessionID)
      log("[background-agent] Deferred failure parent wake until parent session is safe:", { sessionID })
      return true
    }
    if (latestWake.shouldReply && latestWake.noReplyAdmittedAt !== undefined) {
      this.reportHold(sessionID, "admitted-awaiting-consumption")
      this.schedulePendingParentWakeFlush(sessionID)
      log("[background-agent] Deferred retained reply-required parent wake until parent session is safe:", {
        sessionID,
      })
      return true
    }
    return false
  }

  clearPendingParentWakeTimer(sessionID: string): void {
    this.deps.pendingQueue.clearTimer(sessionID)
  }

  // A retained reply-required wake is only liveness insurance for a deposit the
  // parent never saw. Assistant output created after the noReply admission means
  // the live turn consumed the deposit — re-dispatching it would inject a
  // duplicate notification and fork a concurrent assistant chain.
  private async dropAdmittedWakeConsumedByParent(sessionID: string, latestWake: PendingParentWake): Promise<boolean> {
    if (latestWake.noReplyAdmittedAt === undefined || latestWake.keyedNotices?.length || latestWake.notifications.some(isRunWakeNotice)) {
      return false
    }
    if (!(await this.deps.sessionInspector.hasAssistantOutputAfterAdmittedWake(sessionID, latestWake))) {
      return false
    }
    this.deps.pendingQueue.deleteWake(sessionID)
    this.deps.dispatchedTracker.clearWake(sessionID)
    log("[background-agent] Dropped retained parent wake after parent consumed admitted notification:", { sessionID })
    return true
  }

  /** What a flush decides from besides the history. */
  private heldState(sessionID: string, wake: PendingParentWake): string {
    return `${JSON.stringify(wake)}\n${this.deps.dispatchedTracker.receiptState(sessionID)}`
  }

  /**
   * Whether this retry would find what the last one found. An idle parent's newest message is read as well, so an
   * answer whose events were missed is still noticed by the next retry; a busy one changes it with every step, and
   * nothing settles before its turn ends.
   */
  private async stillHeld(sessionID: string, wake: PendingParentWake, sessionActive: boolean): Promise<boolean> {
    if (!this.unchangedHistory?.isUnchanged(sessionID, this.heldState(sessionID, wake))) return false
    return sessionActive ||
      fingerprint(await this.deps.sessionInspector.loadNewestMessage(sessionID)) === this.newestMessages.get(sessionID)
  }

  private async sendParentWakePrompt(
    sessionID: string,
    latestWake: PendingParentWake,
    options: {
      readonly emptyAssistantTurnRetry: boolean
      readonly toolWaitDecision: ToolWaitDeferralDecision
      readonly forceNoReply?: boolean
      readonly retainPendingWake?: boolean
      readonly skipPromptGateStatusCheck?: boolean
      readonly receiptHistory?: () => Promise<ParentWakeHistory | undefined>
      readonly reportAllHeld?: Parameters<typeof sendParentWakePrompt>[0]["reportAllHeld"]
    },
  ): Promise<void> {
    if (!this.deps.isOpen() || this.deps.dispatchedTracker.hasInFlight(sessionID) ||
      this.deps.pendingQueue.getWake(sessionID) !== latestWake) return
    // Mark the dispatch in-flight BEFORE the pending entry is deleted so there is
    // never an observable instant where neither the pending queue, the dispatched
    // tracker, nor this marker reports an owed wake. The dispatch await below can
    // run for many seconds (prompt-gate status/message checks + dispatch); by the
    // time it resolves the wake is either tracked as dispatched or requeued back
    // into pending, so clearing the marker in `finally` cannot reopen the gap.
    this.deps.dispatchedTracker.markInFlight(sessionID, latestWake)
    this.noticeHolds.delete(sessionID)
    const notifications = latestWake.notifications
    try {
      if (options.retainPendingWake !== true) {
        this.deps.pendingQueue.deleteWake(sessionID)
      }

      await sendParentWakePrompt({
        client: this.deps.notifierDeps.client,
        directory: this.deps.notifierDeps.directory,
        sessionID,
        readSessionRoute: () => readSessionRoute(this.deps.notifierDeps.client, sessionID, this.deps.notifierDeps.directory),
        latestWake,
        sightings: this.deps.sightings,
        ...(options.forceNoReply !== undefined ? { forceNoReply: options.forceNoReply } : {}),
        ...(options.retainPendingWake !== undefined ? { retainPendingWake: options.retainPendingWake } : {}),
        ...(options.skipPromptGateStatusCheck !== undefined
          ? { skipPromptGateStatusCheck: options.skipPromptGateStatusCheck }
          : {}),
        emptyAssistantTurnRetry: options.emptyAssistantTurnRetry,
        toolWaitDecision: options.toolWaitDecision,
        shouldDispatch: this.deps.isOpen,
        personStoppedSince: async (notices) => {
          const stoppedAt = await readPersonStoppedAt(this.deps.notifierDeps, sessionID)
          return stoppedAt !== undefined &&
            noticesBeforeStop({ notifications: [...notices], arrivedAt: latestWake.arrivedAt }, stoppedAt).length === notices.length
        },
        reserveDispatch: this.deps.notifierDeps.reserveOwnerWork,
        getDispatchedWake: () => this.deps.dispatchedTracker.getWake(sessionID),
        hasRecordedPromptAfterDispatch: (wake) =>
          this.deps.sessionInspector.hasRecordedPromptMessageAfterDispatchedWake(sessionID, wake),
        trackDispatchedWake: (wake, dispatchedAt) => {
          if (this.deps.isOpen()) this.deps.dispatchedTracker.trackWake(sessionID, wake, dispatchedAt)
        },
        trackInFlightParts: (parts, dispatchedAt, noReply) => this.deps.dispatchedTracker.markInFlightReceipts(sessionID,
          parts.map((part) => {
            const shouldReply = noticeWantsReply(latestWake, part.notice)
            return { ...part, dispatchedAt, shouldReply, ...(noReply && shouldReply ? { admitOnly: true } : {}) }
          })),
        requeueWake: (wake) => this.requeueWake(sessionID, wake),
        scheduleFlush: (delayMs) => this.schedulePendingParentWakeFlush(sessionID, delayMs),
        reportHold: (reason) => this.reportHold(sessionID, reason),
        ...(options.reportAllHeld ? { reportAllHeld: options.reportAllHeld } : {}),
        reportNoticeHold: (notice, reason) => {
          const holds = this.noticeHolds.get(sessionID) ?? new Map<string, string>()
          holds.set(notice, reason)
          this.noticeHolds.set(sessionID, holds)
        },
        readHistory: () => options.receiptHistory?.() ?? this.deps.receiptHistory.readForWake(sessionID, latestWake),
        allowNextLook: () => this.deps.receiptHistory.allowLook(sessionID, latestWake),
        readForReminders: (notices) => this.deps.receiptHistory.readForReminders(sessionID, latestWake, notices),
        dropPendingNotices: (settled) => {
          if (this.deps.pendingQueue.getWake(sessionID) === latestWake && latestWake.notifications === notifications) {
            this.dropNotices(sessionID, latestWake, settled)
          }
        },
        reconcileDispatched: (messages) => {
          for (const wake of this.deps.dispatchedTracker.reconcileRunWakes(sessionID, messages)) {
            this.deps.receiptHistory.allowLook(sessionID, wake)
            this.requeueWake(sessionID, wake)
            this.schedulePendingParentWakeFlush(sessionID)
          }
        },
        hasTrackedRunNotice: (notice, key) => this.deps.dispatchedTracker.hasRunNotice(sessionID, notice, key),
      })
    } finally {
      this.deps.dispatchedTracker.clearInFlight(sessionID)
      if (!this.deps.pendingQueue.hasWake(sessionID)) this.forgetHolds(sessionID)
    }
  }

  private forgetHolds(sessionID: string): void {
    this.holdReasons.delete(sessionID)
    this.holdCounts.delete(sessionID)
    this.noticeHolds.delete(sessionID)
    this.heldRetries.delete(sessionID)
  }

  /**
   * After a person ended the last turn, what came in before that starts no turn and gets no reminder: it is stored, if it
   * is not yet, and the model reads it with the next message. What came in later follows the switch of its own item.
   * Returns whether such a notice starts a turn now: nothing runs that it could reach instead.
   */
  private holdNoticesFromBeforeStop(sessionID: string, wake: PendingParentWake, messages: readonly ParentWakeSessionMessage[]): boolean {
    const stoppedAt = personStoppedAt(sessionID, messages)
    if (stoppedAt === undefined) return false
    const before = noticesBeforeStop(wake, stoppedAt)
    this.deps.notifierDeps.onLetGo?.(sessionID, before)
    wake.silentNotices = [...new Set([...(wake.silentNotices ?? []), ...before])]
    wake.shouldReply = wake.notifications.some((notice) => noticeWantsReply(wake, notice))
    // One that names no run has no receipt to settle it by. Left here or as sent, it would count as undelivered.
    const stored = before.filter((notice) => !isRunWakeNotice(notice) && !wake.keyedNotices?.includes(notice) &&
      isNoticeStored(messages, notice, wake.arrivedAt?.[notice] ?? wake.queuedAt ?? 0))
    if (this.deps.dispatchedTracker.getWake(sessionID)?.notifications.every((notice) => stored.includes(notice))) {
      this.deps.dispatchedTracker.clearWake(sessionID)
    }
    this.dropNotices(sessionID, wake, stored)
    const since = messages.slice(messages.findLastIndex((message) => (message.info?.role ?? message.role) === "assistant") + 1)
    return wake.shouldReply && since.every((message) => isTerminalNoReplyUserMessage(message))
  }

  /** Takes notices out of a pending wake, which goes with its last one. */
  private dropNotices(sessionID: string, wake: PendingParentWake, dropped: readonly string[]): void {
    if (dropped.length === 0) return
    const remaining = wake.notifications.filter((notice) => !dropped.includes(notice))
    if (remaining.length === 0) {
      this.deps.pendingQueue.deleteWake(sessionID)
      return
    }
    wake.shouldReply = remaining.some((notice) => noticeWantsReply(wake, notice))
    wake.notifications = remaining
  }

  private reportHold(sessionID: string, reason: string): void {
    const repeated = this.holdReasons.get(sessionID) === reason
    this.holdCounts.set(sessionID, repeated ? (this.holdCounts.get(sessionID) ?? 0) + 1 : 1)
    if (repeated) return
    this.holdReasons.set(sessionID, reason)
    log("[background-agent] Holding owed parent wake:", { sessionID, reason })
  }

  private async isSessionActive(sessionID: string): Promise<boolean> {
    return isOpenCodeSessionActive(this.deps.notifierDeps.client, sessionID)
  }

  // Past this delay a wake stops waiting for the parent's turn to end: opencode reads a prompt stored during a turn at
  // that turn's next tool step, so the running turn sees it. The history checks still decide between a reply and a
  // noReply deposit whose reply is retained until the parent's output shows it read it.
  private shouldForceDispatchAfterActiveDefer(wake: PendingParentWake): boolean {
    return this.getQueuedAgeMs(wake) >= (this.deps.busyParentWakeDelayMs ?? PENDING_PARENT_WAKE_MAX_ACTIVE_DEFER_MS)
  }

  private getQueuedAgeMs(wake: PendingParentWake): number {
    return Date.now() - (wake.queuedAt ?? Date.now())
  }

  private hasRecentParentSessionActivity(sessionID: string): boolean {
    return this.deps.sessionInspector.hasRecentActivity(sessionID)
  }

  private async confirmParentWakeStillSafeForReply(
    sessionID: string,
    wake: PendingParentWake,
    decision: ToolWaitDeferralDecision,
  ): Promise<ToolWaitDeferralDecision> {
    if (!decision.skipPromptGateToolStateCheck) {
      return decision
    }
    return this.deps.sessionInspector.shouldDeferForHistory(sessionID, wake)
  }

  private requeueWake(sessionID: string, latestWake: PendingParentWake): void {
    if (this.deps.isOpen()) this.deps.pendingQueue.requeueWake(sessionID, latestWake)
  }
}
