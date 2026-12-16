import { identifyRunWakePart, recoveryPointerText, storedRunNotice, terminalRunIDs, type RunWakePart } from "./parent-wake-run-notice"
import { isOnlyUnreadWake, type ParentWakeHistory } from "./parent-wake-session-message"

type RunWakeDecision =
  | { readonly kind: "settled" }
  | { readonly kind: "held"; readonly reason: string; readonly unansweredMessageID?: string }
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
}): RunWakeDecision {
  const { sessionID, notice, history: { messages, complete }, wantsReply, noReply, tracked } = input
  const result = identifyRunWakePart(sessionID, notice)
  const evidence: { unansweredMessageID?: string; displacedToolReply?: boolean } = {}
  const admission = storedRunNotice(result, messages, evidence)
  if (admission === "conflicting") return { kind: "held", reason: "stored-notice-conflict" }
  if (admission === "consumed" || (!wantsReply && (admission === "no-reply" || admission === "reply" || admission === "failed-reply"))) {
    return { kind: "settled" }
  }
  const runIDs = terminalRunIDs(notice)
  const displacedToolReply = complete && runIDs.length > 0 && evidence.displacedToolReply
  if (tracked && !input.recoverDisplaced && !displacedToolReply) return { kind: "held", reason: admission === "absent" ? "admission-unconfirmed" : "admitted-awaiting-consumption" }
  if (admission === "absent") {
    if (tracked || input.recoverDisplaced) return { kind: "held", reason: "admission-unconfirmed" }
    return complete ? { kind: "send", part: result } : { kind: "held", reason: "receipt-history-incomplete" }
  }
  if (admission === "unidentified") return { kind: "held", reason: "stored-notice-identity-unverified" }

  const pointerText = runIDs.map(recoveryPointerText).join("\n\n") || input.fallbackPointer
  const displaced = (messageID: string | undefined) => input.recoverDisplaced && messageID !== undefined && !isOnlyUnreadWake(messages, messageID)
  let canSendPointer = admission === "no-reply" || admission === "failed-reply" ||
    displaced(evidence.unansweredMessageID) || displacedToolReply
  let toolDisplacementAuthority = displacedToolReply && admission === "reply"
  if ((canSendPointer || admission === "reply") && pointerText) {
    for (let attempt = 0; attempt <= messages.length; attempt++) {
      const pointer = identifyRunWakePart(sessionID, notice, pointerText, attempt)
      const pointerEvidence: { unansweredMessageID?: string; explicitFailure?: boolean } = {}
      const reply = storedRunNotice(pointer, messages, pointerEvidence)
      if (reply !== "absent") evidence.unansweredMessageID = pointerEvidence.unansweredMessageID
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
      if (reply === "absent" && !noReply && canSendPointer) return complete ? { kind: "send", part: pointer } : { kind: "held", reason: "receipt-history-incomplete" }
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
