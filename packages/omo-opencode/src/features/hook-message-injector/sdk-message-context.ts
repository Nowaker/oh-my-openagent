import {
  findFirstMessageWithAgentFromMessages,
  readFirstSDKAgent,
  readNearestSDKContext,
  type OpencodeClient,
} from "./sdk-message-lookup"
import { log } from "../../shared/logger"
import type { StoredMessage } from "./types"

export async function findMessageContextFromSDK(
  client: OpencodeClient,
  sessionID: string,
  includeFirstAgent = true,
): Promise<{ prevMessage: StoredMessage | null; firstMessageAgent: string | null }> {
  const caller = "findMessageContextFromSDK"
  let latest: Awaited<ReturnType<typeof readNearestSDKContext>>
  try {
    latest = await readNearestSDKContext(client, sessionID, caller)
  } catch (error) {
    log("[findMessageContextFromSDK] SDK message fetch failed", { sessionID, error: String(error) })
    return { prevMessage: null, firstMessageAgent: null }
  }
  let firstMessageAgent: string | null = null
  if (includeFirstAgent) {
    try {
      firstMessageAgent = latest.completeHistory
        ? findFirstMessageWithAgentFromMessages(latest.completeHistory)
        : await readFirstSDKAgent(client, sessionID, caller)
    } catch (error) {
      log("[findMessageContextFromSDK] First-agent lookup failed", { sessionID, error: String(error) })
    }
  }
  return { prevMessage: latest.prevMessage, firstMessageAgent }
}
