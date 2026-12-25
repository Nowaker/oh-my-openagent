import { checkSessionExistence } from "../../features/background-agent/session-existence"
import type { OpencodeClient } from "./types"

export async function isSyncSessionDeleted(client: OpencodeClient, sessionID: string): Promise<boolean> {
  return (await checkSessionExistence(client, sessionID)) === "missing"
}

export function formatDeletedSyncSessionError(sessionID: string): string {
  return `Error: Session ${sessionID} no longer exists, so this task cannot be continued. Completed sync task sessions are deleted after background_task.taskCleanupDelayMs (default 10 minutes). Start a new task with subagent_type or category instead of passing this task_id.`
}
