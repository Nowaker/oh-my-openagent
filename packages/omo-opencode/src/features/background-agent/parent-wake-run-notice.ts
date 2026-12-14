import { createHash } from "node:crypto"
import {
  createInternalAgentTextPart,
  hasInternalNoReplyMarker,
  isSyntheticOrInternalTextPart,
  stripInternalInitiatorMarkers,
  withInternalNoReplyMarker,
} from "../../shared/internal-initiator-marker"
import type { ParentWakeSessionMessage } from "./parent-wake-session-message"

export type RunWakePart = {
  readonly key: string
  readonly text: string
}

export type RunWakeAdmission = "absent" | "conflicting" | "unidentified" | "no-reply" | "reply" | "failed-reply" | "consumed"

const RUN_ID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
const TERMINAL_NOTICE = /^<system-reminder>\r?\n\[BACKGROUND TASK (?:COMPLETED|CANCELLED|INTERRUPTED|ERROR|GROUP COMPLETE)\]\r?\n/
const TERMINAL_RUN_ID = new RegExp(`^<run-id>(${RUN_ID})</run-id>\\r?$`, "gim")
const RECOVERY_HEADER = "[BACKGROUND TASK RESULTS ABOVE]"
const RECOVERY_POINTER = new RegExp(
  `^<system-reminder>\\r?\\n\\[BACKGROUND TASK RESULTS ABOVE\\]\\r?\\n(?:[^<>\\r\\n]+\\r?\\n)*<resume-run-id>(${RUN_ID})</resume-run-id>\\r?\\n</system-reminder>$`,
  "i",
)

export function terminalRunIDs(notification: string): readonly string[] {
  if (!TERMINAL_NOTICE.test(notification)) return []
  const metadata = notification.replace(/<(result|error)>[\s\S]*?<\/\1>/g, "")
  return [...new Set([...metadata.matchAll(TERMINAL_RUN_ID)].flatMap(([, id]) => id ? [id.toLowerCase()] : []))]
}

export function recoveryPointerRunID(notification: string): string | undefined {
  return RECOVERY_POINTER.exec(stripInternalInitiatorMarkers(notification))?.[1]?.toLowerCase()
}

export function isRunWakeNotice(notice: string): boolean {
  return terminalRunIDs(notice).length > 0 || recoveryPointerRunID(notice) !== undefined
}

export function recoveryPointerText(runID: string): string {
  return `<system-reminder>
${RECOVERY_HEADER}
A background task notice above still needs your attention.
<resume-run-id>${runID}</resume-run-id>
</system-reminder>`
}

export function identifyRunWakePart(sessionID: string, notice: string, replyPointer?: string, retry = 0): RunWakePart {
  const fields = [sessionID, notice, replyPointer ?? null]
  const key = createHash("sha256").update(JSON.stringify(retry ? [...fields, retry] : fields)).digest("hex")
  return { key, text: stripInternalInitiatorMarkers(replyPointer ?? notice) }
}

export function runWakePromptPart(identity: RunWakePart, noReply: boolean) {
  const part = createInternalAgentTextPart(identity.text)
  return { ...(noReply ? withInternalNoReplyMarker(part) : part), metadata: { omoParentWake: identity.key } }
}

export function storedRunNotice(identity: RunWakePart, messages: readonly ParentWakeSessionMessage[], evidence?: {
  unansweredMessageID?: string
}): RunWakeAdmission {
  const admitted = new Map<string, { readonly noReply: boolean; answer?: "consumed" | "failed-reply" | "reply" }>()
  let unidentified = false
  let consumed = false
  for (const message of messages) {
    const role = message.info?.role ?? message.role
    const parentID = message.info?.parentID
    const receipt = parentID ? admitted.get(parentID) : undefined
    if (receipt && role === "assistant") {
      const finish = message.info?.finish ?? message.finish
      const error = message.info?.error ?? message.error
      const completed = typeof (message.info?.time?.completed ?? message.time?.completed) === "number"
      const text = message.parts?.some((part) => part.type === "text" && part.text?.trim())
      if (!completed || finish === "tool-calls" || finish === "tool_calls") {
        receipt.answer = "reply"
      } else if (error != null || finish === "error" || finish === "length" || finish === "content-filter") {
        receipt.answer = "failed-reply"
      } else if (finish === "stop" && text) {
        consumed = true
      } else {
        receipt.answer = (finish === "stop" || finish === "unknown") && message.parts !== undefined && !text
          ? "failed-reply" : "reply"
      }
    }
    const messageID = message.info?.id ?? message.id
    for (const part of message.parts ?? []) {
      const text = part.text
      const matchesPayload = role === "user" && typeof text === "string" && isSyntheticOrInternalTextPart(part) &&
        stripInternalInitiatorMarkers(text) === identity.text
      if (part.metadata?.omoParentWake === identity.key) {
        if (!matchesPayload || !messageID || !part.id) return "conflicting"
        admitted.set(messageID, { noReply: hasInternalNoReplyMarker(text) })
      } else if (matchesPayload && part.metadata?.omoParentWake === undefined) {
        unidentified = true
      }
    }
  }
  if (consumed) return "consumed"
  const replies = [...admitted.values()].filter(({ noReply, answer }) => !noReply || answer !== undefined)
  if (evidence) evidence.unansweredMessageID = [...admitted.entries()].findLast(([, row]) => !row.noReply && row.answer === undefined)?.[0]
  if (replies.some(({ answer }) => answer !== "failed-reply")) return "reply"
  if (replies.length > 0) return "failed-reply"
  if (admitted.size > 0) return "no-reply"
  return unidentified ? "unidentified" : "absent"
}
