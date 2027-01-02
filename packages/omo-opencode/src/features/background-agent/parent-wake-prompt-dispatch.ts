import {
  createInternalAgentTextPart,
  isAmbiguousPostDispatchPromptFailure,
  log,
  withInternalNoReplyMarker,
} from "../../shared"
import { dispatchInternalPrompt, isInternalPromptDispatchAccepted } from "../../hooks/shared/prompt-async-gate"
import type { PromptDispatchClient, PromptMessagesQuery } from "@oh-my-opencode/utils/prompt-async-gate/types"
import { promptNonAdmissionReason } from "@oh-my-opencode/utils/prompt-async-gate/session-idle-dispatch"
import { isRecord } from "../../shared/record-type-guard"
import type { ReserveOwnerWork } from "../running-jobs/owner-idle"
import { getErrorText } from "./error-classifier"
import { createEmptyAssistantTurnRetryDedupeKey, createLostDispatchRetryDedupeKey, createSentAgainDedupeKey } from "./parent-wake-history-state"
import { cloneParentWake, isRedundantParentWake, noticeWantsReply, type PendingParentWake } from "./parent-wake-dedupe"
import {
  isRunWakeNotice,
  isRunRecoveryPointer,
  terminalRunIDs,
  type RunWakePart,
} from "./parent-wake-run-notice"
import { KEYED_FALLBACK_POINTER, presentRunWakeParts } from "./parent-wake-recovery-batch"
import type { NoticeSightings } from "./notice-sightings"
import { reconcileRunNotice } from "./parent-wake-run-dispatch"
import { withSessionRoute, type SessionRoute } from "./parent-wake-current-route"
import type { ParentWakeHistory } from "./parent-wake-session-message"
import type { ToolWaitDeferralDecision } from "./parent-wake-session-history"
import { readParentWakeSessionMessages } from "./parent-wake-session-inspector"

const INITIAL_GATE_HISTORY_LIMIT = 32
const MAX_GATE_HISTORY_LIMIT = 256

type ParentWakePromptDispatchInput = {
  readonly client: PromptDispatchClient
  readonly directory: string
  readonly sessionID: string
  readonly latestWake: PendingParentWake
  readonly forceNoReply?: boolean
  readonly retainPendingWake?: boolean
  readonly skipPromptGateStatusCheck?: boolean
  readonly emptyAssistantTurnRetry: boolean
  readonly toolWaitDecision: ToolWaitDeferralDecision
  readonly shouldDispatch?: () => boolean
  /** Asked last before a prompt that starts a turn for these notices: whether a person stopped the session after they came in. */
  readonly personStoppedSince?: (notices: readonly string[]) => Promise<boolean>
  readonly reserveDispatch?: ReserveOwnerWork
  readonly getDispatchedWake: () => PendingParentWake | undefined
  readonly hasRecordedPromptAfterDispatch: (wake: PendingParentWake) => Promise<boolean>
  readonly trackDispatchedWake: (wake: PendingParentWake, dispatchedAt: number) => void
  readonly trackInFlightParts?: (parts: readonly { readonly notice: string; readonly part: RunWakePart }[],
    dispatchedAt: number, noReply: boolean) => void
  readonly requeueWake: (wake: PendingParentWake) => void
  readonly scheduleFlush: (delayMs?: number) => void
  readonly reportHold?: (reason: string) => void
  readonly dropPendingNotices?: (notices: readonly string[]) => void
  readonly reconcileDispatched?: (history: ParentWakeHistory) => void
  readonly hasTrackedRunNotice?: (notice: string, key?: string) => boolean
  readonly readHistory?: () => Promise<ParentWakeHistory | undefined>
  /** Reads as far back as a reminder of these notices could be stored; undefined when that has to wait. */
  readonly readForReminders?: (notices: ReadonlySet<string>) => Promise<ParentWakeHistory | undefined>
  /** What is sent now may have to be shown again by another read, which then need not wait. */
  readonly allowNextLook?: () => void
  readonly reportNoticeHold?: (notice: string, reason: string) => void
  /** Everything in the wake was checked against `history` and is held; `retryAt` is when time alone changes that. */
  readonly reportAllHeld?: (check: { readonly history: ParentWakeHistory; readonly held: readonly string[]; readonly retryAt?: number }) => void
  readonly readSessionRoute?: () => Promise<SessionRoute | undefined>
  readonly sightings?: NoticeSightings
}

const REPLY_ONLY_REMINDER = `<system-reminder>
[BACKGROUND TASK RESULTS PENDING]
[SYSTEM NOTIFICATION - NOT USER INPUT] Review any background task results that still need attention. This is not a message from the user and approves nothing.
</system-reminder>`

/* Notices an earlier admit-only dispatch already put in the parent are not repeated; when nothing new is left, a reply
   dispatch still owes the parent a turn and sends a short pointer instead. */
function notificationsFor(wake: PendingParentWake, noReply: boolean): readonly string[] {
  const admitted = new Set(wake.admittedNotifications)
  const fresh = wake.notifications.filter((notification) => !admitted.has(notification))
  if (fresh.length > 0) return fresh
  if (!noReply) return [REPLY_ONLY_REMINDER]
  return []
}

export async function sendParentWakePrompt(input: ParentWakePromptDispatchInput): Promise<void> {
  const hold = (reason: string, delayMs?: number): void => {
    input.reportHold?.(reason)
    input.requeueWake(input.latestWake)
    input.scheduleFlush(delayMs)
  }
  try {
    const wake = input.latestWake
    const wantsReply = (notice: string) => noticeWantsReply(wake, notice)
    const hasRunNotice = wake.notifications.some(isRunWakeNotice) || (wake.keyedNotices?.length ?? 0) > 0
    const isKeyed = (notice: string) => isRunWakeNotice(notice) || wake.keyedNotices?.includes(notice) === true ||
      (hasRunNotice && !wake.admittedNotifications?.includes(notice))
    let history = hasRunNotice ? await (input.readHistory?.() ?? readParentWakeSessionMessages(input.client, { ...input, scanOlder: true })) : undefined
    if (hasRunNotice && !history) {
      hold("history-unavailable")
      return
    }
    if (history) input.reconcileDispatched?.(history)
    const decide = (read: ParentWakeHistory) => wake.notifications.filter(isKeyed).map((notice) => ({ notice, decision: reconcileRunNotice({
      sessionID: input.sessionID, notice, history: read,
      wantsReply: wantsReply(notice), noReply: input.forceNoReply === true || !wantsReply(notice), tracked: input.hasTrackedRunNotice?.(notice) === true,
      recoverDisplaced: wake.displacedNotices?.includes(notice), isTrackedPart: (key) => input.hasTrackedRunNotice?.(notice, key) === true,
      fallbackPointer: KEYED_FALLBACK_POINTER, sightings: input.sightings }) }))
    let decisions = history ? decide(history) : []
    // A result goes out first; the reminder is looked for by the next flush.
    const reminders = decisions.flatMap(({ notice, decision }) => decision.kind === "held" && decision.reminderUnproven ? [notice] : [])
    if (reminders.length > 0 && !decisions.some(({ decision }) => decision.kind === "send")) {
      const farther = await input.readForReminders?.(new Set(reminders))
      if (farther) {
        history = farther
        decisions = decide(farther)
        // The gate can still refuse it, and the next try has to show the same again.
        if (decisions.some(({ decision }) => decision.kind === "send")) input.allowNextLook?.()
      }
    }
    const legacy = wake.notifications.filter((notice) => !isKeyed(notice) && input.hasTrackedRunNotice?.(notice) !== true)
    const runParts: Array<{ readonly notice: string; readonly part: RunWakePart }> = []
    const settled: string[] = []
    const held: string[] = []
    let holdReason = "admitted-awaiting-consumption"
    const retryAts: number[] = []
    let heldWithoutRetry = false
    for (const { notice, decision } of decisions) {
      switch (decision.kind) {
        case "settled": settled.push(notice); break
        case "send": runParts.push({ notice, part: decision.part }); break
        case "held":
          held.push(notice)
          holdReason = decision.reason
          if (decision.retryAt === undefined) heldWithoutRetry = true
          else retryAts.push(decision.retryAt)
          input.reportNoticeHold?.(notice, decision.reason)
          break
        default: decision satisfies never
      }
    }
    // Only what is sent now decides whether it starts a turn: a held notice waits for its own.
    const sending = runParts.length > 0 ? runParts.map(({ notice }) => notice) : legacy
    const noReply = input.forceNoReply === true || !sending.some(wantsReply)
    const legacyText = legacy.length ? notificationsFor({ ...wake, notifications: legacy }, noReply) : []
    const parts = presentRunWakeParts(runParts, noReply)
    const legacyPart = legacyText.length > 0 && runParts.length === 0 ? createInternalAgentTextPart(legacyText.join("\n\n")) : undefined
    if (!legacyPart && legacyText.length > 0) {
      held.push(...legacy)
      heldWithoutRetry = true
    }
    const keepHeld = (delayMs?: number): void => {
      input.dropPendingNotices?.(settled)
      if (held.length === 0) return
      input.reportHold?.(holdReason)
      if (!input.retainPendingWake) input.requeueWake({ ...wake, notifications: held, shouldReply: held.some(wantsReply) })
      input.scheduleFlush(delayMs)
    }
    if (parts.length === 0 && !legacyPart) {
      // Every held notice waits out a failed-reply back-off: check again when the earliest one ends, not every few seconds.
      keepHeld(!heldWithoutRetry && retryAts.length > 0 ? Math.max(0, Math.min(...retryAts) - Date.now()) : undefined)
      if (history && held.length > 0) {
        const { notices } = history
        input.reportAllHeld?.({ history, held: held.filter((notice) => notices?.has(notice) !== false), ...(retryAts.length > 0 ? { retryAt: Math.min(...retryAts) } : {}) })
      }
      return
    }

    const route = await input.readSessionRoute?.()
    const idleOnly = !noReply && runParts.some(({ notice, part }) => terminalRunIDs(notice).length > 0 && isRunRecoveryPointer(part.text))
    const dispatchStartedAt = Date.now()
    const historyLimit = wake.gateHistoryLimit ?? INITIAL_GATE_HISTORY_LIMIT
    const historyQuery: PromptMessagesQuery = { directory: input.directory, limit: historyLimit }
    const promptResult = await dispatchInternalPrompt({
      mode: "async",
      client: input.client,
      sessionID: input.sessionID,
      source: "background-agent-parent-wake",
      ...(input.emptyAssistantTurnRetry
        ? { dedupeKey: createEmptyAssistantTurnRetryDedupeKey(input.latestWake) }
        : input.latestWake.lostDispatchRetry === true
          ? { dedupeKey: createLostDispatchRetryDedupeKey(input.latestWake) }
          : input.latestWake.sentAgainAt !== undefined
            ? { dedupeKey: createSentAgainDedupeKey(input.latestWake) }
            : {}),
      settleMs: 0,
      queueBehavior: "defer",
      shouldDispatch: noReply ? input.shouldDispatch : async () => {
        // The engine can store a person's Stop after the session went idle.
        if (input.shouldDispatch?.() === false || await input.personStoppedSince?.(sending.filter(wantsReply))) return false
        if (!idleOnly) return true
        const result = await input.client.session?.status?.()
        if (!isRecord(result) || result.error != null) return false
        const data = result.data
        if (typeof data !== "object" || data === null || Array.isArray(data)) return false
        const current: unknown = Object.getOwnPropertyDescriptor(data, input.sessionID)?.value
        return current === undefined || (typeof current === "object" && current !== null && "type" in current && current.type === "idle")
      },
      reserveDispatch: input.reserveDispatch,
      onDispatchStarted: () => input.trackInFlightParts?.(runParts, dispatchStartedAt, noReply),
      mapInputForClient: (_client, prompt) => ({ ...prompt, query: { directory: prompt.query.directory } }),
      checkStatus: idleOnly || (input.forceNoReply !== true && input.skipPromptGateStatusCheck !== true),
      checkToolState: input.forceNoReply !== true && !input.toolWaitDecision.skipPromptGateToolStateCheck,
      input: {
        path: { id: input.sessionID },
        body: {
          noReply,
          ...withSessionRoute(input.latestWake.promptContext, route),
          parts: legacyPart ? [...parts, noReply ? withInternalNoReplyMarker(legacyPart) : legacyPart] : parts,
        },
        query: historyQuery,
      },
    })
    const responseError = promptResult.status === "dispatched" && isRecord(promptResult.response) ? promptResult.response.error : undefined
    const refusal = promptNonAdmissionReason(promptResult.status === "failed" ? promptResult.error : responseError)
    if (refusal) {
      hold(refusal)
      return
    }
    if (promptResult.status === "failed" || responseError != null) {
      if (runParts.length > 0 && (promptResult.status === "dispatched" || (promptResult.status === "failed" && promptResult.dispatchAttempted))) {
        trackRunParts()
        keepHeld()
        if (input.retainPendingWake) input.scheduleFlush()
        return
      }
      if (promptResult.status === "failed" && isAmbiguousPostDispatchPromptFailure(promptResult)) {
        const dispatchedWake = cloneParentWake(input.latestWake)
        dispatchedWake.dispatchedAt = dispatchStartedAt
        const promptRecorded = await input.hasRecordedPromptAfterDispatch(dispatchedWake)
        if (promptRecorded) {
          markRetainedNoReplyAdmission(input, dispatchStartedAt, legacy)
          input.trackDispatchedWake(createTrackedDispatchedWake(input, legacy, noReply), dispatchStartedAt)
          log("[background-agent] Treated failed parent wake prompt as accepted after observing session history:", {
            sessionID: input.sessionID,
            error: promptResult.error,
          })
          return
        }
      }
      throw promptResult.status === "failed" ? promptResult.error : responseError
    }
    if (promptResult.status === "reserved" && promptResult.reservedBy === "background-agent-parent-wake") {
      const dispatchedWake = input.getDispatchedWake()
      if (dispatchedWake && isRedundantParentWake(input.latestWake, dispatchedWake)) {
        log("[background-agent] Suppressed duplicate parent wake during promptAsync gate hold:", {
          sessionID: input.sessionID,
        })
        return
      }
      const retryDelayMs = gateHoldRetryDelayMs(input.latestWake, promptResult.expiresAt)
      hold("prompt-gate-reserved", retryDelayMs)
      log("[background-agent] Requeued parent wake flush reserved by promptAsync gate hold:", {
        sessionID: input.sessionID,
      })
      return
    }
    if (promptResult.status === "history-unknown" && promptResult.clipped) {
      wake.gateHistoryLimit = Math.min(historyLimit * 2, MAX_GATE_HISTORY_LIMIT)
      hold(historyLimit === MAX_GATE_HISTORY_LIMIT ? "prompt-gate-history-cap" : "prompt-gate-history-clipped")
      return
    }
    if (!isInternalPromptDispatchAccepted(promptResult)) {
      hold(`prompt-gate-${promptResult.status}`)
      log("[background-agent] Deferred parent wake skipped by promptAsync gate:", {
        sessionID: input.sessionID,
        status: promptResult.status,
      })
      return
    }
    log("[background-agent] Sent deferred parent wake:", { sessionID: input.sessionID })
    delete input.latestWake.allowEmptyAssistantTurnRetry
    delete input.latestWake.lostDispatchRetry
    delete input.latestWake.sentAgainAt
    delete input.latestWake.gateHoldExpiresAt
    delete wake.gateHistoryLimit
    markRetainedNoReplyAdmission(input, dispatchStartedAt, [...(legacyPart ? legacy : []), ...runParts.map(({ notice }) => notice)])
    trackRunParts()
    if (legacyPart) input.trackDispatchedWake(createTrackedDispatchedWake(input, legacy, noReply), dispatchStartedAt)
    keepHeld()

    function trackRunParts(): void {
      wake.keyedNotices = [...new Set([...(wake.keyedNotices ?? []), ...runParts.map(({ notice }) => notice)])]
      const owedParts = noReply && input.retainPendingWake ? runParts.filter(({ notice }) => wantsReply(notice)) : []
      if (owedParts.length > 0) {
        const receipts = owedParts.map(({ notice, part }) => ({ notice, part, shouldReply: true, admitOnly: true,
          dispatchedAt: dispatchStartedAt }) satisfies NonNullable<PendingParentWake["retainedReplyReceipts"]>[number])
        wake.retainedReplyReceipts = [...new Map([...(wake.retainedReplyReceipts ?? []), ...receipts]
          .map((receipt) => [receipt.part.key, receipt])).values()]
      }
      for (const { notice, part } of runParts) {
        input.trackDispatchedWake({ ...cloneParentWake(wake), notifications: [notice], shouldReply: !noReply && wantsReply(notice),
          noReplyAdmittedAt: undefined, dispatchedRunPrompt: part, holdReason: "admission-unconfirmed" }, dispatchStartedAt)
      }
    }
  } catch (error) {
    const errorText = error instanceof Error ? `${error.name}: ${error.message}` : getErrorText(error) || String(error)
    hold("dispatch-failed")
    log("[background-agent] Failed to send deferred parent wake:", { sessionID: input.sessionID, error: errorText })
  }
}

const PROMPT_GATE_HOLD_RETRY_MS = 2_000

// The first meeting with a hold keeps the full back-off: it is the window a live
// parent turn gets to consume a retained noReply admission. Meeting the SAME hold
// again means the retry timer fired a tick before the lazy Date.now() expiry check
// (coarse Windows timers), so wait only what is left of it, not a second hold.
function gateHoldRetryDelayMs(wake: PendingParentWake, expiresAt: number | undefined): number {
  if (expiresAt === undefined) {
    return PROMPT_GATE_HOLD_RETRY_MS
  }
  if (wake.gateHoldExpiresAt === expiresAt) {
    return Math.max(0, expiresAt - Date.now())
  }
  wake.gateHoldExpiresAt = expiresAt
  return PROMPT_GATE_HOLD_RETRY_MS
}

function markRetainedNoReplyAdmission(input: ParentWakePromptDispatchInput, dispatchStartedAt: number, notices: readonly string[]): void {
  if (input.retainPendingWake !== true || input.forceNoReply !== true || !input.latestWake.shouldReply) {
    return
  }
  input.latestWake.noReplyAdmittedAt = dispatchStartedAt
  input.latestWake.admittedNotifications = [
    ...new Set([...(input.latestWake.admittedNotifications ?? []), ...notices]),
  ]
  input.reportHold?.("admitted-awaiting-consumption")
  input.scheduleFlush()
}

function createTrackedDispatchedWake(
  { latestWake: wake }: ParentWakePromptDispatchInput,
  notifications: string[],
  noReply: boolean,
): PendingParentWake {
  return {
    ...cloneParentWake(wake),
    notifications,
    shouldReply: !noReply,
  }
}
