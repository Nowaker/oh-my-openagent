import type { PluginInput } from "@opencode-ai/plugin"
import { resolvePromptContextFromSessionMessages } from "../../features/background-agent/compaction-aware-message-resolver"
import { log } from "../../shared"
import type { DelegatedModelConfig } from "../../shared/model-resolution-types"
import { isRecord } from "../../shared/record-type-guard"
import { withReadDeadline } from "../delegate-task/parent-provider"
import { runsOnPickedModel } from "../delegate-task/picked-model-record"

/** Enough to find a session's last turn. */
const NEWEST_MESSAGES = 32

function storedModel(session: unknown): DelegatedModelConfig | undefined {
  const model = isRecord(session) && isRecord(session.model) ? session.model : undefined
  if (typeof model?.providerID !== "string" || typeof model.id !== "string") return undefined
  return {
    providerID: model.providerID,
    modelID: model.id,
    ...(typeof model.variant === "string" ? { variant: model.variant } : {}),
  }
}

/**
 * What a continued session runs on: the model and effort of its last turn, or else the ones the engine stored with the
 * session. The stored ones are named, because a prompt that names only its agent runs on the agent's own model. Without
 * either the engine decides. A session without any message is "new". Both reads end after two seconds.
 */
export async function readContinuedModel(
  client: PluginInput["client"],
  sessionID: string,
): Promise<"new" | { readonly model: DelegatedModelConfig | undefined }> {
  const path = { id: sessionID }
  const unread = (what: string) => (error: unknown) => {
    log("[call_omo_agent] Could not read a continued session", { sessionID, what, error: String(error) })
    return { data: undefined }
  }
  const [history, session] = await Promise.all([
    withReadDeadline((signal) =>
      client.session.messages({ path, query: { limit: NEWEST_MESSAGES }, signal }),
    ).catch(unread("history")),
    withReadDeadline((signal) => client.session.get({ path, signal })).catch(unread("session")),
  ])
  const messages = Array.isArray(history.data) ? history.data : undefined
  if (messages?.length === 0) return "new"

  const last = messages && resolvePromptContextFromSessionMessages(messages, sessionID)?.model
  const model: DelegatedModelConfig | undefined =
    last?.providerID && last.modelID
      ? { providerID: last.providerID, modelID: last.modelID, ...(last.variant ? { variant: last.variant } : {}) }
      : storedModel(session.data)
  if (!model) return { model: undefined }
  return {
    model: {
      ...model,
      // Without a variant OpenCode would apply the agent's own, so the model's default is asked for by name.
      variant: model.variant ?? "default",
      ...(runsOnPickedModel(sessionID, model) === true ? { picked: true as const } : {}),
    },
  }
}
