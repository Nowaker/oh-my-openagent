import { TaskRecoveryStore } from "../../features/background-agent/task-recovery-store"
import { log } from "../../shared/logger"
import { SyncResumeStore } from "./sync-resume-store"

type Model = { readonly providerID: string; readonly modelID: string }

/**
 * Whether a person picked the model a child runs on, by the record its launch left: a background task's, or that of a
 * foreground call. A child that moved to another model since, such as a fallback, no longer runs on the pick.
 */
export function runsOnPickedModel(sessionID: string, model: Model): boolean {
  return [new SyncResumeStore(), new TaskRecoveryStore()].some((store) => {
    try {
      const recorded = store.read(sessionID)?.model
      return (
        recorded?.picked === true && recorded.providerID === model.providerID && recorded.modelID === model.modelID
      )
    } catch (error) {
      log("[task] Could not read whether a child's model was picked", { sessionID, error: String(error) })
      return false
    }
  })
}
