import type { DelegateTaskArgs, ToolContextWithMetadata } from "./types"
import type { ExecutorContext, ParentContext } from "./executor-types"
import { publishToolMetadata } from "../../features/tool-metadata-store"
import { resolveToolCallID } from "../../features/tool-metadata-store/resolve-tool-call-id"
import { offerTaskResumeHandoff, type ResumeHandoff } from "../../features/background-agent/resume-handoff"
import { formatDetailedError } from "./error-formatting"
import { getSessionTools } from "../../shared/session-tools-store"
import { buildTaskMetadataBlock } from "../../features/tool-metadata-store/task-metadata-contract"
import { resolveMetadataModel } from "./resolve-metadata-model"
import { getTaskID } from "./task-id"
import { backgroundLaunchFollowUp } from "./background-launch-follow-up"
import { placeContinuation, placeSessionFallbackChain } from "./continuation-tier"
import { withNote } from "../../shared/provider-inheritance"

export async function executeBackgroundContinuation(
  args: DelegateTaskArgs,
  ctx: ToolContextWithMetadata,
  executorCtx: ExecutorContext,
  parentContext: ParentContext,
  systemContent?: string,
): Promise<string> {
  const { manager } = executorCtx
  const taskID = getTaskID(args)

  try {
    if (!taskID) {
      throw new Error("task_id is required to continue a background task")
    }

    const effectivePrompt = systemContent ? `${systemContent}\n\n${args.prompt}` : args.prompt
    const callId = resolveToolCallID(ctx)
    let placementNote: string | undefined

    const task = await manager.resume({
      sessionId: taskID,
      prompt: effectivePrompt,
      parentSessionId: parentContext.sessionID,
      parentMessageId: parentContext.messageID,
      parentModel: parentContext.model,
      parentAgent: parentContext.agent,
      parentTools: getSessionTools(parentContext.sessionID),
      wake: args.wake,
      place: async (child) => {
        const placement = await placeContinuation({
          client: executorCtx.client,
          sessionID: taskID,
          parentSessionID: parentContext.sessionID,
          parent: parentContext.model,
          current: child.model,
          agent: child.agent,
          category: child.category,
          pins: executorCtx,
        })
        placementNote = placement.note
        placeSessionFallbackChain(executorCtx.modelFallbackControllerAccessor, taskID, placement)
        return {
          ...(placement.moved && placement.model ? { model: placement.model } : {}),
          fallbackChain: placement.placeChain(child.fallbackChain),
        }
      },
      ...(callId ? { offerHandoff: (reserve: () => ResumeHandoff | undefined) => offerTaskResumeHandoff({
        parentSessionId: parentContext.sessionID, childSessionId: taskID, callId,
      }, reserve) } : {}),
    })
    const sessionId = task.sessionId
    const backgroundTaskId = task.id
    const resolvedModel = resolveMetadataModel(task.model, parentContext.model)

    const bgContMeta = {
      title: args.description,
      metadata: {
        prompt: args.prompt,
        agent: task.agent,
        ...(task.category !== undefined ? { category: task.category } : {}),
        ...(args.requested_subagent_type !== undefined
          ? { requested_subagent_type: args.requested_subagent_type }
          : {}),
        load_skills: args.load_skills,
        description: args.description,
        run_in_background: args.run_in_background,
        taskId: sessionId,
        backgroundTaskId,
        sessionId,
        command: args.command,
        model: resolvedModel,
      },
    }
    await publishToolMetadata(ctx, bgContMeta)

    return withNote(`Background task continued.

Background Task ID: ${backgroundTaskId}
Description: ${task.description}
Agent: ${task.agent}
Status: ${task.status}

Agent continues with full previous context preserved.
${backgroundLaunchFollowUp(args.wake)}

${buildTaskMetadataBlock({
  sessionId,
  backgroundTaskId,
  agent: task.agent,
  category: task.category,
})}`, placementNote)
  } catch (error) {
    return formatDetailedError(error, {
      operation: "Continue background task",
      args,
      sessionID: taskID,
    })
  }
}
