import { TaskRecoveryStore } from "../../features/background-agent/task-recovery-store"
import { log } from "../../shared/logger"
import { SyncResumeStore } from "./sync-resume-store"

type Model = { readonly providerID: string; readonly modelID: string }

export function sameModel(left: Model, right: Model): boolean {
  return left.providerID === right.providerID && left.modelID === right.modelID
}

/**
 * Whether a person picked the model a child runs on, by the record its launch left: a background task's, or that of a
 * foreground call. A child that moved to another model since, such as a fallback, no longer runs on the pick. "unknown"
 * when a record cannot be read and the other one does not name the pick.
 */
export function runsOnPickedModel(sessionID: string, model: Model): boolean | "unknown" {
  const answers = [new SyncResumeStore(), new TaskRecoveryStore()].map((store) => {
    try {
      const recorded = store.read(sessionID)?.model
      return recorded?.picked === true && sameModel(recorded, model)
    } catch (error) {
      log("[task] Could not read whether a child's model was picked", { sessionID, error: String(error) })
      return "unknown"
    }
  })
  return answers.includes(true) || (answers.includes("unknown") && "unknown")
}
