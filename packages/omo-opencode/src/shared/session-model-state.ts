export type SessionModel = { providerID: string; modelID: string }

const sessionModels = new Map<string, SessionModel>()

export function setSessionModel(sessionID: string, model: SessionModel): void {
  sessionModels.set(sessionID, model)
}

export function getSessionModel(sessionID: string): SessionModel | undefined {
  return sessionModels.get(sessionID)
}

const parentProviders = new Map<string, string>()

/** The provider the parent ran on when it last gave this child work; undefined leaves what is known. */
export function setParentProvider(childSessionID: string, providerID: string | undefined): void {
  if (providerID !== undefined) parentProviders.set(childSessionID, providerID)
}

export function getParentProvider(childSessionID: string): string | undefined {
  return parentProviders.get(childSessionID)
}

export function clearSessionModel(sessionID: string): void {
  sessionModels.delete(sessionID)
  parentProviders.delete(sessionID)
}
