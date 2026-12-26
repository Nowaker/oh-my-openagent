import { log } from "../shared"
import { readOldestSessionValue } from "../shared/recent-session-messages"

interface SessionMessage {
  info?: {
    id?: string
    agent?: string
    role?: string
  }
}

type SessionClient = {
  session: {
    messages: (opts: { path: { id: string } }) => Promise<{ data?: SessionMessage[] }>
  }
}

export async function resolveSessionAgent(client: SessionClient, sessionId: string): Promise<string | undefined> {
  try {
    return await readOldestSessionValue<SessionMessage, string>(
      client,
      { sessionID: sessionId, caller: "resolveSessionAgent" },
      (messages) => messages.find(({ info }) => !!info?.agent)?.info?.agent,
    )
  } catch (error) {
    log("[session-agent-resolver] Failed to resolve agent from session", {
      sessionId,
      error: String(error),
    })
  }
  return undefined
}
