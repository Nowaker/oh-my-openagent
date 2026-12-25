/** "asked": the person's own words in this message ask for ultrawork. "replayed": an earlier message of theirs did. */
export type UltraworkMessageMode = "asked" | "replayed"

const ultraworkMessages = new WeakMap<object, UltraworkMessageMode>()

/** Remembers that a message a person typed runs in ultrawork mode. */
export function markUltraworkMessage(message: object, mode: UltraworkMessageMode): void {
  ultraworkMessages.set(message, mode)
}

export function getUltraworkMessageMode(message: object): UltraworkMessageMode | undefined {
  return ultraworkMessages.get(message)
}
