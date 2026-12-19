import { log } from "../../shared"
import { resolveRegisteredAgentName } from "../claude-code-session-state"
import { isRecord } from "../../shared/record-type-guard"
import type { ParentWakePromptContext } from "./parent-wake-dedupe"
import type { ParentWakeNotifierClient } from "./parent-wake-notifier-types"

export type SessionRoute = Pick<ParentWakePromptContext, "agent" | "model" | "variant">

const SESSION_ROUTE_READ_TIMEOUT_MS = 5_000

/* The agent and model a wake runs on are the session's saved selection: the session row, which only an explicit
   choice rewrites. A one-off override on a delivered prompt or schedule leaves it alone, so the newest user message is
   not the selection, and the route captured when the task finished goes stale as soon as someone switches the session
   (a revive onto another provider). */
export async function readSessionRoute(client: ParentWakeNotifierClient, sessionID: string, directory: string): Promise<SessionRoute | undefined> {
  if (!client.session.get) return undefined
  try {
    const response = await client.session.get({ path: { id: sessionID }, query: { directory },
      signal: AbortSignal.timeout(SESSION_ROUTE_READ_TIMEOUT_MS) })
    const row = isRecord(response) && response.error == null && isRecord(response.data) ? response.data : undefined
    if (!row) return undefined
    const agent = typeof row.agent === "string" && row.agent ? row.agent : undefined
    const model = isRecord(row.model) ? row.model : undefined
    const providerID = typeof model?.providerID === "string" ? model.providerID : undefined
    const modelID = typeof model?.id === "string" ? model.id : typeof model?.modelID === "string" ? model.modelID : undefined
    const variant = typeof model?.variant === "string" && model.variant ? model.variant : undefined
    const route: SessionRoute = {
      ...(agent ? { agent } : {}),
      ...(providerID && modelID ? { model: { providerID, modelID }, ...(variant ? { variant } : {}) } : {}),
    }
    return route.agent || route.model ? route : undefined
  } catch (error) {
    log("[background-agent] Could not read the parent session's saved route; sending the wake without one:", {
      sessionID,
      error: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}

/* A wake never re-asserts the route captured when its task finished. Without a readable saved route it names none,
   and the engine applies its own rule. */
export function withSessionRoute(context: ParentWakePromptContext, route: SessionRoute | undefined): ParentWakePromptContext {
  const routed: ParentWakePromptContext = { ...context }
  delete routed.agent
  delete routed.model
  delete routed.variant
  const agent = route?.agent && (resolveRegisteredAgentName(route.agent) ?? route.agent)
  return { ...routed, ...route, ...(agent ? { agent } : {}) }
}
