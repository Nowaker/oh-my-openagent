const sessionProviderPins = new Map<string, string>()

/** Child sessions started by look_at or task with an explicit provider or model, by that provider; fallback and override hooks leave their model alone. */
export const ProviderPinRegistry = {
  register: (sessionID: string, provider: string): void => {
    sessionProviderPins.set(sessionID, provider)
  },

  get: (sessionID: string): string | undefined => {
    return sessionProviderPins.get(sessionID)
  },

  has: (sessionID: string): boolean => {
    return sessionProviderPins.has(sessionID)
  },

  remove: (sessionID: string): void => {
    sessionProviderPins.delete(sessionID)
  },

  clear: (): void => {
    sessionProviderPins.clear()
  },
}
