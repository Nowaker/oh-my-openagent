const ultraworkMessages = new WeakSet<object>()

/** Remembers that a message runs in ultrawork mode, whether its own words asked for it or an earlier prompt did. */
export function markUltraworkMessage(message: object): void {
  ultraworkMessages.add(message)
}

export function isUltraworkMessage(message: object): boolean {
  return ultraworkMessages.has(message)
}
