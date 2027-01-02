import { isDeliveredNotice, noticeMark, noticeWire, type NoticeMark } from "./background-notice"
import { isRecord } from "./record-type-guard"

export const OMO_INTERNAL_INITIATOR_MARKER = "<!-- OMO_INTERNAL_INITIATOR -->"

export const OMO_INTERNAL_NOREPLY_MARKER = "<!-- OMO_INTERNAL_NOREPLY -->"

const INTERNAL_INITIATOR_MARKER_DETECT_PATTERN = /<!--\s*OMO_INTERNAL_INITIATOR\s*-->/
const INTERNAL_NOREPLY_MARKER_DETECT_PATTERN = /<!--\s*OMO_INTERNAL_NOREPLY\s*-->/
const INTERNAL_INITIATOR_MARKER_PATTERN = /\n*<!--\s*OMO_INTERNAL_INITIATOR\s*-->\s*/g
const INTERNAL_NOREPLY_MARKER_PATTERN = /\n*<!--\s*OMO_INTERNAL_NOREPLY\s*-->\s*/g

export type InternalInitiatorTextPartLike = {
  type?: string
  text?: string
  synthetic?: boolean
  metadata?: unknown
}

export type InternalInitiatorMessageLike = {
  role?: string
  info?: { role?: string }
  parts?: readonly InternalInitiatorTextPartLike[]
}

export function hasInternalInitiatorMarker(text: string): boolean {
  return INTERNAL_INITIATOR_MARKER_DETECT_PATTERN.test(text)
}

export function hasInternalNoReplyMarker(text: string): boolean {
  return INTERNAL_NOREPLY_MARKER_DETECT_PATTERN.test(text)
}

export function isTextPartLike(
  part: InternalInitiatorTextPartLike,
): part is InternalInitiatorTextPartLike & { type: "text"; text: string } {
  return part.type === "text" && typeof part.text === "string"
}

/**
 * Whether OMO, or Vibeterm on its behalf, wrote this text part: marked in its text, or in its metadata, which names a
 * background notice or carries the mark of `moveInternalMarkerToMetadata`.
 */
export function isInternalTextPart(part: InternalInitiatorTextPartLike): boolean {
  return (
    isTextPartLike(part) &&
    (hasInternalInitiatorMarker(part.text) ||
      hasInternalMetadata(part.metadata) ||
      noticeMark(part) !== undefined ||
      isDeliveredNotice(part))
  )
}

export function hasInternalMetadata(metadata: unknown): boolean {
  return isRecord(metadata) && metadata.omoInternal === true
}

/**
 * Marks an internal part in its metadata instead of its text. The Vibeterm fork of opencode runs a prompt whose text
 * carries the marker on the profile stored with the session, whatever model the prompt names. A prompt that has to run
 * on the model it names therefore carries no marker there, and OMO still tells it from a person's.
 */
export function moveInternalMarkerToMetadata<T extends InternalInitiatorTextPartLike>(part: T): T {
  if (!isTextPartLike(part) || !hasInternalInitiatorMarker(part.text)) return part
  return {
    ...part,
    text: part.text.replace(INTERNAL_INITIATOR_MARKER_PATTERN, "\n").trimEnd(),
    metadata: { ...(isRecord(part.metadata) ? part.metadata : {}), omoInternal: true },
  }
}

export function isSyntheticOrInternalTextPart(part: InternalInitiatorTextPartLike): boolean {
  return isTextPartLike(part) && (part.synthetic === true || isInternalTextPart(part))
}

export function isRealUserTextPart(
  part: InternalInitiatorTextPartLike,
): part is InternalInitiatorTextPartLike & { type: "text"; text: string } {
  return isTextPartLike(part) && !isSyntheticOrInternalTextPart(part)
}

export function isSyntheticOrInternalOnlyTextParts(
  parts: readonly InternalInitiatorTextPartLike[] | undefined,
): boolean {
  const textParts = (parts ?? []).filter(isTextPartLike)
  return textParts.length > 0 && textParts.every(isSyntheticOrInternalTextPart)
}

export function isSyntheticOrInternalUserMessage(message: InternalInitiatorMessageLike): boolean {
  const role = message.info?.role ?? message.role
  return role === "user" && isSyntheticOrInternalOnlyTextParts(message.parts)
}

/** Whether OMO sent this part without wanting a reply. A background notice says so in its metadata; its text is a program's. */
export function isNoReplyTextPart(part: InternalInitiatorTextPartLike): boolean {
  if (!isTextPartLike(part)) return false
  const mark = noticeMark(part)
  return mark ? mark.noReply === true : hasInternalNoReplyMarker(part.text)
}

export function isTerminalNoReplyUserMessage(message: InternalInitiatorMessageLike): boolean {
  const role = message.info?.role ?? message.role
  if (role !== "user") {
    return false
  }
  const textParts = (message.parts ?? []).filter(isTextPartLike)
  return textParts.some(isNoReplyTextPart)
}

export function isRealUserMessage(message: InternalInitiatorMessageLike): boolean {
  const role = message.info?.role ?? message.role
  return role === "user" && !isSyntheticOrInternalUserMessage(message)
}

export function stripInternalInitiatorMarkers(text: string): string {
  return text.replace(INTERNAL_INITIATOR_MARKER_PATTERN, "").replace(INTERNAL_NOREPLY_MARKER_PATTERN, "").trimEnd()
}

export function createInternalAgentTextPart(text: string): {
  type: "text"
  text: string
} {
  const cleanText = stripInternalInitiatorMarkers(text)
  return {
    type: "text",
    text: `${cleanText}\n${OMO_INTERNAL_INITIATOR_MARKER}`,
  }
}

/** The part to send a background notice in: marked in its metadata, or in its text for a notice in the form used before. */
export function createNoticeTextPart(notice: string, noReply = false): {
  type: "text"
  text: string
  metadata?: { backgroundNotice: NoticeMark }
} {
  const wire = noticeWire(notice)
  if (wire) return { type: "text", text: wire.text, metadata: { backgroundNotice: { ...wire.mark, ...(noReply && { noReply: true as const }) } } }
  const part = createInternalAgentTextPart(notice)
  return noReply ? withInternalNoReplyMarker(part) : part
}

export type OmoDirectiveKind =
  | "todo-continuation"
  | "boulder-continuation"
  | "boulder-completion"
  | "compaction-recovery"
  | "goal-continuation"
  | "ralph-loop"
  | "runtime-fallback"
  | "continuation"

export function createInternalAgentContinuationTextPart(
  text: string,
  kind: OmoDirectiveKind = "continuation",
): {
  type: "text"
  text: string
  synthetic: true
  metadata: { compaction_continue: true; omoDirective: { kind: OmoDirectiveKind } }
} {
  return {
    ...createInternalAgentTextPart(text),
    synthetic: true,
    metadata: { compaction_continue: true, omoDirective: { kind } },
  }
}

export function withInternalNoReplyMarker<T extends { type: "text"; text: string }>(part: T): T {
  if (hasInternalNoReplyMarker(part.text)) {
    return part
  }
  return { ...part, text: `${part.text}\n${OMO_INTERNAL_NOREPLY_MARKER}` }
}
