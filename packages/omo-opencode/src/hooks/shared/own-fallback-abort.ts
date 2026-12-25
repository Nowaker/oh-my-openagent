/**
 * How long after a note an abort still counts as the fallback's own. The engine reports the abort within moments; a note
 * whose abort is never reported must not hide a later stop.
 */
const NOTE_LIFETIME_MS = 10_000

const notedAt = new Map<string, number>()

/** Notes that OMO's own model fallback is about to abort this session's turn, to send it again on another model. */
export function noteOwnFallbackAbort(sessionID: string): void {
  const now = Date.now()
  for (const [noted, at] of notedAt) if (now - at > NOTE_LIFETIME_MS) notedAt.delete(noted)
  notedAt.set(sessionID, now)
}

/** Whether an abort just reported for this session is the noted one; the note is then used up. */
export function takeOwnFallbackAbort(sessionID: string): boolean {
  const at = notedAt.get(sessionID)
  notedAt.delete(sessionID)
  return at !== undefined && Date.now() - at <= NOTE_LIFETIME_MS
}
