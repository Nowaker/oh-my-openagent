import type { NoticeSightings } from "./notice-sightings"
import { identifyRunWakePart, recoveryPointerText, storedRunNotice, terminalRunIDs, type RunWakePart } from "./parent-wake-run-notice"
import { isOnlyUnreadWake, type ParentWakeHistory, type ParentWakeSessionMessage } from "./parent-wake-session-message"

const FAILED_REPLY_BACKOFF_BASE_MS = 60_000
const FAILED_REPLY_BACKOFF_MAX_MS = 60 * 60_000

type RunWakeDecision =
  | { readonly kind: "settled"
    /** It is stored, as quietly as it was meant to be, and no turn has read it yet. */
    readonly unread?: true }
  | { readonly kind: "held"; readonly reason: string; readonly unansweredMessageID?: string; readonly retryAt?: number
    /** Only that no earlier reminder is stored further back is left to show. */
    readonly reminderUnproven?: true }
  | { readonly kind: "send"; readonly part: RunWakePart }

export function reconcileRunNotice(input: {
  readonly sessionID: string
  readonly notice: string
  readonly history: ParentWakeHistory
  readonly wantsReply: boolean
  readonly noReply: boolean
  readonly tracked: boolean
  readonly fallbackPointer?: string
  readonly recoverDisplaced?: boolean
  readonly isTrackedPart?: (key: string) => boolean
  /** A person ended the last turn: what is stored is read with the next message, without a reminder. */
  readonly holdReminders?: boolean
  readonly now?: number
  readonly sightings?: NoticeSightings
}): RunWakeDecision {
  const { sessionID, notice, history: { messages, complete, unproven, notices, reminderUnproven }, wantsReply, noReply, tracked } = input
  // Queued while the history was read: what was read says nothing about it.
  if (notices?.has(notice) === false) return { kind: "held", reason: "receipt-history-incomplete" }
  const result = identifyRunWakePart(sessionID, notice)
  const evidence: { unansweredMessageID?: string; displacedToolReply?: boolean; failedAt?: number } = {}
  const admission = storedRunNotice(result, messages, evidence, undefined, input.sightings)
  if (admission === "conflicting") return { kind: "held", reason: "stored-notice-conflict" }
  if (admission === "consumed") return { kind: "settled" }
  if (!wantsReply && (admission === "no-reply" || admission === "reply" || admission === "failed-reply")) return { kind: "settled", unread: true }
  const runIDs = terminalRunIDs(notice)
  const displacedToolReply = complete && runIDs.length > 0 && evidence.displacedToolReply
  if (tracked && !input.recoverDisplaced && !displacedToolReply) return { kind: "held", reason: admission === "absent" ? "admission-unconfirmed" : "admitted-awaiting-consumption" }
  if (admission === "absent") {
    if (tracked || input.recoverDisplaced) return { kind: "held", reason: "admission-unconfirmed" }
    return complete && !unproven?.has(result.key) ? { kind: "send", part: result } : { kind: "held", reason: "receipt-history-incomplete" }
  }
  if (admission === "unidentified") return { kind: "held", reason: "stored-notice-identity-unverified" }

  const pointerText = runIDs.map(recoveryPointerText).join("\n\n") || input.fallbackPointer
  const displaced = (messageID: string | undefined) => input.recoverDisplaced && messageID !== undefined && !isOnlyUnreadWake(messages, messageID)
  let canSendPointer = admission === "no-reply" || admission === "failed-reply" ||
    displaced(evidence.unansweredMessageID) || displacedToolReply
  let toolDisplacementAuthority = displacedToolReply && admission === "reply"
  let failure = evidence.failedAt === undefined ? undefined : { at: evidence.failedAt, count: 1 }
  if ((canSendPointer || admission === "reply") && pointerText) {
    for (let attempt = 0; attempt <= messages.length; attempt++) {
      const pointer = identifyRunWakePart(sessionID, notice, pointerText, attempt)
      const pointerEvidence: { unansweredMessageID?: string; explicitFailure?: boolean; failedAt?: number } = {}
      const reply = storedRunNotice(pointer, messages, pointerEvidence, notice, input.sightings)
      if (reply !== "absent") evidence.unansweredMessageID = pointerEvidence.unansweredMessageID
      if (reply === "failed-reply") {
        failure = pointerEvidence.failedAt === undefined ? undefined : { at: pointerEvidence.failedAt, count: (failure?.count ?? 0) + 1 }
      }
      if (reply === "conflicting") return { kind: "held", reason: "stored-notice-conflict" }
      if (reply === "consumed") return { kind: "settled" }
      if (!canSendPointer && complete && runIDs.length > 0 && reply === "failed-reply" && pointerEvidence.explicitFailure) {
        const index = messages.findIndex((row) => row.parts?.some((part) => part.metadata?.omoParentWake === pointer.key))
        if (index >= 0) {
          const prior: { displacedToolReply?: boolean } = {}
          storedRunNotice(result, messages.slice(0, index), prior)
          toolDisplacementAuthority = prior.displacedToolReply === true
          canSendPointer = toolDisplacementAuthority
        }
      }
      if (reply === "absent" && input.isTrackedPart?.(pointer.key)) return { kind: "held", reason: "admission-unconfirmed" }
      if (reply === "absent" && !noReply && canSendPointer && !input.holdReminders) {
        if (!complete || unproven?.has(pointer.key)) return { kind: "held", reason: "receipt-history-incomplete" }
        const retryAt = failure && failedReplyRetryAt(failure, messages, input.now ?? Date.now())
        if (retryAt !== undefined) return { kind: "held", reason: "failed-reply-backoff", retryAt }
        return reminderUnproven?.has(notice) ? { kind: "held", reason: "receipt-history-incomplete", reminderUnproven: true } : { kind: "send", part: pointer }
      }
      const lastTurnRow = messages.findLast((row) => {
        const role = row.info?.role ?? row.role
        return role === "user" || role === "assistant"
      })
      const pointerDisplaced = displaced(pointerEvidence.unansweredMessageID) &&
        (lastTurnRow?.info?.id ?? lastTurnRow?.id) !== pointerEvidence.unansweredMessageID
      if (toolDisplacementAuthority && !pointerEvidence.explicitFailure) break
      if (reply !== "failed-reply" && !pointerDisplaced) break
    }
  }
  return { kind: "held", reason: "admitted-awaiting-consumption", unansweredMessageID: evidence.unansweredMessageID }
}

/* A turn that failed with an error (provider out of capacity, usage limit, outage) means the session cannot run right
   now, and pointing it at the notice again at once only fails again.
   Each consecutive failure doubles the wait, from one minute up to an hour. Any turn that finishes without an error
   after the failure shows the session can run again, and the pointer is owed at once. */
function failedReplyRetryAt(failure: { readonly at: number; readonly count: number },
  messages: readonly ParentWakeSessionMessage[], now: number): number | undefined {
  const retryAt = failure.at + Math.min(FAILED_REPLY_BACKOFF_BASE_MS * 2 ** (failure.count - 1), FAILED_REPLY_BACKOFF_MAX_MS)
  if (now >= retryAt) return undefined
  const ranSince = messages.some((row) => {
    const created = row.info?.time?.created ?? row.time?.created
    const completed = row.info?.time?.completed ?? row.time?.completed
    const finish = row.info?.finish ?? row.finish
    return (row.info?.role ?? row.role) === "assistant" && typeof created === "number" && created > failure.at &&
      typeof completed === "number" && (row.info?.error ?? row.error) == null &&
      finish !== "error" && finish !== "length" && finish !== "content-filter"
  })
  return ranSince ? undefined : retryAt
}
