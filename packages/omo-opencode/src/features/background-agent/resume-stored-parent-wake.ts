import { isRecord } from "../../shared/record-type-guard"
import { resolveDispatchClient } from "../../shared/live-server-route"
import { readParentWakeSessionMessages } from "./parent-wake-session-inspector"
import { isOnlyUnreadWake } from "./parent-wake-session-message"

export async function resumeStoredParentWake(client: unknown, input: {
  readonly sessionID: string
  readonly directory: string
  readonly messageID: string
}): Promise<boolean> {
  const routed = (await resolveDispatchClient(client, input.sessionID)).client
  const session = isRecord(routed) ? routed.session : undefined
  if (!isRecord(session) || typeof session.messages !== "function") return false
  const transport = session._client
  if (!isRecord(transport) || typeof transport.post !== "function") return false
  const history = await readParentWakeSessionMessages({ session: { messages: session.messages.bind(session) } }, input)
  if (!history || !isOnlyUnreadWake(history.messages, input.messageID)) return false
  const response: unknown = await transport.post({
    url: "/session/{sessionID}/send-now",
    path: { sessionID: input.sessionID },
    query: { directory: input.directory },
    signal: AbortSignal.timeout(5_000),
  })
  return isRecord(response) && isRecord(response.data) && response.data.sessionID === input.sessionID &&
    Array.isArray(response.data.messageIDs) && response.data.messageIDs.includes(input.messageID)
}
