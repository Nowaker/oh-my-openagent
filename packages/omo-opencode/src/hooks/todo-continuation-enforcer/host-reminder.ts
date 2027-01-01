import { readTodoReminderDecision } from "../../features/run-continuation-state/host-authority"
import { log } from "../../shared/logger"
import { HOOK_NAME } from "./constants"

export function decideTodoReminder(sessionID: string, phase: "countdown" | "pre-dispatch" | "dispatch"): "absent" | "unreadable" | "allow" | "refuse" {
  const decision = readTodoReminderDecision(sessionID)
  switch (decision.kind) {
    case "absent":
      return "absent"
    case "unreadable":
      log(`[${HOOK_NAME}] Host reminder decision unreadable; using existing behavior`, { sessionID, phase })
      return "unreadable"
    case "decided":
      if (!decision.remind) {
        log(`[${HOOK_NAME}] Host suppressed todo reminder`, { sessionID, phase, reason: decision.reason })
      } else if (decision.warning) {
        log(`[${HOOK_NAME}] Host could not apply reminder policy; using existing behavior`, {
          sessionID, phase, reason: decision.reason,
        })
      }
      return decision.remind ? "allow" : "refuse"
  }
}
