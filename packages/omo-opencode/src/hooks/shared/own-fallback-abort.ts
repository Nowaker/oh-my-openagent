/**
 * How long an abort still counts as the fallback's own once its call has returned or failed: the engine reports it within
 * moments then. A note whose abort is never reported must not hide a later stop.
 */
const SETTLED_NOTE_MS = 10_000
/** The same for a call that never returns. The engine can take a minute to end a turn before it answers. */
const PENDING_NOTE_MS = 120_000

type Note = { expiresAt: number }
const notes = new Map<string, Note>()

/** Runs an abort by which OMO's own model fallback ends this session's turn to send it again on another model. */
export async function abortForOwnFallback<T>(sessionID: string, abort: () => Promise<T>): Promise<T> {
  const now = Date.now()
  for (const [noted, { expiresAt }] of notes) if (now > expiresAt) notes.delete(noted)
  const note: Note = { expiresAt: now + PENDING_NOTE_MS }
  notes.set(sessionID, note)
  try {
    return await abort()
  } finally {
    note.expiresAt = Date.now() + SETTLED_NOTE_MS
  }
}

/** Whether an abort just reported for this session is such a one; its note is then used up. */
export function takeOwnFallbackAbort(sessionID: string): boolean {
  const note = notes.get(sessionID)
  notes.delete(sessionID)
  return note !== undefined && Date.now() <= note.expiresAt
}
