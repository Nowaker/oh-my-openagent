const MAX_SIGHTINGS = 1_000

/**
 * When this process first read each notice as stored, by its own clock. The time on the stored message says less:
 * OpenCode sets it before its `chat.message` hooks and stores the message after them, seconds later on a busy machine, so
 * a step can start in between without the notice. A sighting is of one stored part: the same notice in another message is
 * seen anew, as every notice is by a new process, which only settles it later.
 */
export class NoticeSightings {
  private readonly sightings = new Map<string, { readonly messageID: string; readonly partID: string; readonly at: number }>()

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** For a notice that the history just read contains in this part: when it was first seen there, which is now for a new one. */
  firstSeenAt(key: string, messageID: string, partID: string): number {
    const known = this.sightings.get(key)
    if (known?.messageID === messageID && known.partID === partID) return known.at
    this.sightings.delete(key)
    const oldest = this.sightings.size >= MAX_SIGHTINGS ? this.sightings.keys().next().value : undefined
    if (oldest !== undefined) this.sightings.delete(oldest)
    const at = this.now()
    this.sightings.set(key, { messageID, partID, at })
    return at
  }
}
