export type SessionModel = { providerID: string; modelID: string }

const sessionModels = new Map<string, SessionModel>()
const currentModels = new Map<string, SessionModel>()

export function setSessionModel(sessionID: string, model: SessionModel): void {
  sessionModels.set(sessionID, model)
  currentModels.set(sessionID, model)
}

export function getSessionModel(sessionID: string): SessionModel | undefined {
  return sessionModels.get(sessionID)
}

/** The model of the step a session is running. After an automatic provider switch its prompt still names another one. */
export function setRunningModel(sessionID: string, model: SessionModel): void {
  currentModels.set(sessionID, model)
}

/** What a session runs on now: the model of its running step, or of a prompt that came after it. */
export function getCurrentModel(sessionID: string): SessionModel | undefined {
  return currentModels.get(sessionID)
}

/** `providerID` is what the parent ran on when it gave the child work, for as long as nothing newer is known. */
export type ChildParent = { readonly sessionID: string; readonly providerID?: string }

const parents = new Map<string, ChildParent>()

export function setParent(childSessionID: string, parent: ChildParent): void {
  parents.set(childSessionID, parent)
}

/** The provider the child's parent runs on now; undefined when nobody could tell. */
export function getParentProvider(childSessionID: string): string | undefined {
  const parent = parents.get(childSessionID)
  return parent && (getCurrentModel(parent.sessionID)?.providerID ?? parent.providerID)
}

export function clearSessionModel(sessionID: string): void {
  sessionModels.delete(sessionID)
  currentModels.delete(sessionID)
  parents.delete(sessionID)
}
