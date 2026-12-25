import type { PluginInput } from "@opencode-ai/plugin"
import { getAgentConfigKey } from "../../shared/agent-display-names"
import { isCybersecModel } from "../../shared/cybersec-inheritance"
import { resolveParentContext } from "./parent-context-resolver"
import { resolveTaskModelPick, type TaskModelDefault, type TaskModelPick } from "./task-model-default"
import type { ToolContextWithMetadata } from "./types"

/** The model picked for an agent that a tool other than `task` starts; none for a parent whose route its subagents keep. */
export async function resolveAgentModelPick(
  client: PluginInput["client"],
  toolContext: ToolContextWithMetadata & { readonly taskModelDefault?: TaskModelDefault },
  agent: string,
): Promise<TaskModelPick | undefined> {
  if (!toolContext.taskModelDefault) return undefined
  const parent = await resolveParentContext(toolContext, client)
  if (isCybersecModel(parent.model)) return undefined
  return resolveTaskModelPick(toolContext.taskModelDefault, { kind: "agent", name: getAgentConfigKey(agent) }, client)
}
