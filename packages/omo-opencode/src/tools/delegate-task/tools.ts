import { buildForkTaskPrompt, isForkSubagent, readParentModel, resolveForkExecution } from "./fork-subagent"
import { tool, type ToolDefinition } from "@opencode-ai/plugin"
import type { DelegatedModelConfig, DelegateTaskToolOptions, ToolContextWithMetadata } from "./types"
import { log } from "../../shared/logger"
import { parseModelString } from "../../shared/model-string-parser"
import { placeLaunch } from "../../shared/launch-placement"
import { loanerTier, plainProvider, withNote } from "../../shared/provider-inheritance"
import { buildSystemContent } from "./prompt-builder"
import {
  resolveSkillContent,
  resolveParentContext,
  executeBackgroundContinuation,
  executeSyncContinuation,
  resolveCategoryExecution,
  resolveSubagentExecution,
  executeUnstableAgentTask,
  executeBackgroundTask,
  executeSyncTask,
} from "./executor"
import { executeFanOut } from "./fan-out"
import { resolvePickedCategoryExecution, resolvePinnedCategoryExecution } from "./provider-pinned-resolution"
import { MODEL_PROVIDERS } from "../../config/schema/provider-models"
import { hasProviderModelPins } from "../../shared/provider-model-pin"
import { prepareDelegateTaskArgs } from "./tool-argument-preparation"
import { createDelegateTaskPresentation } from "./tool-description"
import type { AvailableSkill } from "../../agents/dynamic-agent-prompt-builder"
import { mergeNativeSkillInfos, type NativeSkillEntry } from "../skill/native-skills"
import type { SkillInfo } from "../skill/types"
import { resolveCategoryName } from "./category-name"
import {
  acceptsTaskModelPicks,
  describeModel,
  resolveTaskModelPick,
  withUnusedPickNote,
  type TaskModelPick,
  type TaskModelPickCall,
} from "./task-model-default"
import { readTaskModelRows, type TaskModelRows } from "./task-model-rows"

async function loadNativeSkillEntries(
  nativeSkills: DelegateTaskToolOptions["nativeSkills"] | undefined,
): Promise<NativeSkillEntry[]> {
  if (!nativeSkills) return []
  try {
    const list = await nativeSkills.all()
    return Array.isArray(list) ? list : []
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err)
    log("[delegate-task] nativeSkills.all() failed; skipping native skills", { error: errorMessage })
    return []
  }
}

function buildPromptNativeSkillInfos(
  availableSkills: AvailableSkill[],
  nativeSkillEntries: NativeSkillEntry[],
  disabledSkills: ReadonlySet<string> | undefined,
): Array<{ name: string; description: string; location: string }> {
  if (nativeSkillEntries.length === 0) return []
  const availableSkillInfos: SkillInfo[] = availableSkills.map((skill) => ({
    name: skill.name,
    description: skill.description,
    location: undefined,
    scope: skill.location === "plugin" ? "builtin" : skill.location,
  }))
  const initialCount = availableSkillInfos.length
  mergeNativeSkillInfos(availableSkillInfos, nativeSkillEntries, disabledSkills)
  return availableSkillInfos.slice(initialCount).map((skill) => ({
    name: skill.name,
    description: skill.description,
    location: skill.location ?? "",
  }))
}

export { resolveCategoryConfig } from "./categories"
export type { SyncSessionCreatedEvent, DelegateTaskToolOptions, BuildSystemContentInput } from "./types"
export { buildSystemContent, buildTaskPrompt } from "./prompt-builder"

const delegateTaskArgsSchema = {
  load_skills: tool.schema
    .array(tool.schema.string())
    .optional()
    .describe(
      'Skill names to inject. Optional; defaults to [] when omitted. Pass an explicit array (e.g. ["git"]) for skill-specific tasks.',
    ),
  description: tool.schema
    .string()
    .optional()
    .describe("Short task description (3-5 words). Auto-generated from prompt if omitted."),
  prompt: tool.schema.string().describe("Full detailed prompt for the agent"),
  run_in_background: tool.schema
    .boolean()
    .optional()
    .describe(
      "Default true: returns a background task ID `bg_...` without waiting for the result. The finished run reports by notice (background_output reads the result again). false blocks this response until the child finishes; use it only for a short child whose result gates your very next call.",
    ),
  wake: tool.schema
    .enum(["each", "none"])
    .optional()
    .describe(
      'Controls whether a background completion notice requests a new turn. Omit to wake only when no other child of yours is found running; with items, the fan-out reports as a group. "each" requests a wake per run. "none" saves ordinary notices for your next turn without waking you, even for the last child. Errors, unrequested cancellations, and interruptions still wake you.',
    ),
  items: tool.schema
    .array(tool.schema.string())
    .optional()
    .describe(
      "Fan-out: a list of work items to split across several background children, each given prompt plus its own contiguous slice. One call is one group.",
    ),
  split: tool.schema
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      "Fan-out: how many children share items (default: one per item). split=2 over 10 items gives 1-5 and 6-10.",
    ),
  category: tool.schema
    .string()
    .optional()
    .describe("REQUIRED if subagent_type not provided. Do NOT provide both category and subagent_type."),
  subagent_type: tool.schema
    .string()
    .optional()
    .describe(
      'REQUIRED if category not provided. Do NOT provide both category and subagent_type. "fork": the child starts from a copy of this conversation, on your own agent and model, so the prompt need not repeat context.',
    ),
  task_id: tool.schema
    .string()
    .optional()
    .describe("Continuation session id (`ses_...`) from task metadata; not a background task id (`bg_...`)."),
}

const providerArgSchema = {
  provider: tool.schema
    .enum(MODEL_PROVIDERS)
    .optional()
    .describe(
      "Run the child on this provider's configured pin for the category or subagent_type, bypassing default model routing and fallbacks. Fails when that provider has no pin for it. Omit for default routing. Not with task_id or fork.",
    ),
}

/** The options with the models as the configuration has them now. */
function withCurrentModels(options: DelegateTaskToolOptions): DelegateTaskToolOptions {
  const current = options.loadCurrentModelConfig?.()
  return current === undefined
    ? options
    : {
        ...options,
        userCategories: current.categories,
        agentOverrides: current.agents,
        providerModels: current.provider_models,
      }
}

export type DelegateTaskDefinition = ToolDefinition & {
  readonly taskModelDefault: 2
  /** The categories and agents a person can pick a model for, on OMO's setting whatever is picked. It changes nothing. */
  readonly taskModelRows: (input: { readonly sessionID: string }) => Promise<TaskModelRows>
}

export function createDelegateTask(options: DelegateTaskToolOptions): DelegateTaskDefinition {
  const { availableCategories, availableSkills, categoryExamples, description } =
    createDelegateTaskPresentation(options)

  const definition = tool({
    description,
    args: hasProviderModelPins(options.providerModels)
      ? { ...delegateTaskArgsSchema, ...providerArgSchema }
      : delegateTaskArgsSchema,
    async execute(args, toolContext) {
      const ctx: ToolContextWithMetadata & TaskModelPickCall = toolContext
      const delegateTaskArgs = await prepareDelegateTaskArgs(args, ctx)

      const runInBackground = delegateTaskArgs.run_in_background === true

      const {
        content: skillContent,
        contents: skillContents,
        error: skillError,
      } = await resolveSkillContent(delegateTaskArgs.load_skills, {
        gitMasterConfig: options.gitMasterConfig,
        browserProvider: options.browserProvider,
        disabledSkills: options.disabledSkills,
        teamModeEnabled: options.teamModeEnabled,
        directory: options.directory,
        targetAgent: delegateTaskArgs.subagent_type,
        nativeSkills: options.nativeSkills,
        getLoadedSkills: options.getLoadedSkills,
      })
      if (skillError) {
        return skillError
      }
      const nativeSkillEntries = await loadNativeSkillEntries(options.nativeSkills)
      const nativeSkillInfos = buildPromptNativeSkillInfos(availableSkills, nativeSkillEntries, options.disabledSkills)

      const continuationSystemContent = buildSystemContent({
        skillContent,
        skillContents,
        availableCategories,
        availableSkills,
        nativeSkillInfos,
      })

      if (delegateTaskArgs.provider && (delegateTaskArgs.task_id || isForkSubagent(delegateTaskArgs.subagent_type))) {
        return `Invalid arguments: provider applies to a new category or subagent_type task. A continuation (task_id) or fork keeps the model its session runs on; omit provider.`
      }

      const parentContext = await resolveParentContext(ctx, options.client)

      const modelOptions = withCurrentModels(options)

      if (delegateTaskArgs.task_id) {
        if (runInBackground) {
          return executeBackgroundContinuation(delegateTaskArgs, ctx, modelOptions, parentContext, continuationSystemContent)
        }
        return executeSyncContinuation(
          delegateTaskArgs,
          ctx,
          modelOptions,
          parentContext,
          undefined,
          continuationSystemContent,
        )
      }

      if (!delegateTaskArgs.category && !delegateTaskArgs.subagent_type) {
        return `Invalid arguments: Must provide either category or subagent_type.`
      }

      let systemDefaultModel: string | undefined
      try {
        const openCodeConfig = await options.client.config.get()
        systemDefaultModel = (openCodeConfig as { data?: { model?: string } })?.data?.model
      } catch (error) {
        if (!(error instanceof Error)) throw error
        systemDefaultModel = undefined
      }

      const inheritedModel = parentContext.model
        ? `${parentContext.model.providerID}/${parentContext.model.modelID}`
        : undefined

      let agentToUse: string
      let categoryModel: DelegatedModelConfig | undefined
      let categoryPromptAppend: string | undefined
      let modelInfo: import("../../features/task-toast-manager/types").ModelFallbackInfo | undefined
      let actualModel: string | undefined
      let isUnstableAgent = false
      let pick: TaskModelPick | undefined
      let fallbackChain: import("../../shared/model-requirements").FallbackEntry[] | undefined
      let maxPromptTokens: number | undefined

      if (delegateTaskArgs.category) {
        const { name, exists } = resolveCategoryName(delegateTaskArgs.category, modelOptions.userCategories)
        // Asked before the category is resolved: one whose required model is missing still runs on a pick.
        if (exists && !delegateTaskArgs.provider) {
          pick = await resolveTaskModelPick(ctx, { kind: "category", name }, options.client)
        }
        let resolution = delegateTaskArgs.provider
          ? resolvePinnedCategoryExecution(delegateTaskArgs, modelOptions, delegateTaskArgs.provider)
          : await resolveCategoryExecution(delegateTaskArgs, modelOptions, inheritedModel, systemDefaultModel, {
              peek: pick?.kind === "used",
            })
        if (pick?.kind === "used") {
          resolution = resolvePickedCategoryExecution(delegateTaskArgs, modelOptions, pick.model, resolution)
        }
        if (resolution.error) {
          return withUnusedPickNote(resolution.error, pick)
        }
        agentToUse = resolution.agentToUse
        categoryModel = resolution.categoryModel
        categoryPromptAppend = resolution.categoryPromptAppend
        modelInfo = resolution.modelInfo
        actualModel = resolution.actualModel
        isUnstableAgent = resolution.isUnstableAgent
        fallbackChain = resolution.fallbackChain
        maxPromptTokens = resolution.maxPromptTokens

        const isRunInBackgroundExplicitlyFalse = isExplicitSyncRun(delegateTaskArgs.run_in_background)

        log("[task] unstable agent detection", {
          category: delegateTaskArgs.category,
          actualModel,
          isUnstableAgent,
          run_in_background_value: delegateTaskArgs.run_in_background,
          run_in_background_type: typeof delegateTaskArgs.run_in_background,
          isRunInBackgroundExplicitlyFalse,
          willForceBackground: isUnstableAgent && isRunInBackgroundExplicitlyFalse,
        })
      } else if (isForkSubagent(delegateTaskArgs.subagent_type)) {
        const resolution = resolveForkExecution(
          parentContext.model
            ? parentContext
            : { ...parentContext, model: await readParentModel(options.client, parentContext.sessionID) },
        )
        if (resolution.error !== undefined) {
          return resolution.error
        }
        agentToUse = resolution.agentToUse
        categoryModel = resolution.categoryModel
        delegateTaskArgs.prompt = buildForkTaskPrompt(delegateTaskArgs.prompt)
      } else {
        const resolution = await resolveSubagentExecution(
          delegateTaskArgs,
          modelOptions,
          parentContext.agent,
          categoryExamples,
          { pickCall: ctx },
        )
        if (resolution.error) {
          return resolution.error
        }
        agentToUse = resolution.agentToUse
        categoryModel = resolution.categoryModel
        fallbackChain = resolution.fallbackChain
        pick = resolution.unusedPick
      }

      const monitorUnstableAgent =
        isUnstableAgent && isExplicitSyncRun(delegateTaskArgs.run_in_background) && !delegateTaskArgs.items?.length
      /* With no resolved model the child runs on the engine's default model,
         so that is the one that would leave the parent's provider. */
      const derived = categoryModel ?? parseModelString(systemDefaultModel ?? "")
      const placement = await placeLaunch({
        client: options.client,
        parent: parentContext.model,
        model: derived,
        fallbackChain,
        sessionID: parentContext.sessionID,
        agent: agentToUse,
      })
      if (placement.model && placement.model !== derived) {
        categoryModel = placement.model
        actualModel = `${categoryModel.providerID}/${categoryModel.modelID}`
      }
      fallbackChain = placement.fallbackChain
      // A fork runs on its parent's own model, so it is on the parent's tier without having been moved there.
      const followedFrom = isForkSubagent(delegateTaskArgs.subagent_type) && loanerTier(categoryModel?.providerID)
        ? plainProvider(categoryModel?.providerID ?? "")
        : placement.followedFrom

      const systemContent = buildSystemContent({
        skillContent,
        skillContents,
        categoryPromptAppend,
        agentName: agentToUse,
        maxPromptTokens,
        model: categoryModel,
        availableCategories,
        availableSkills,
        nativeSkillInfos,
      })

      const noted = (result: string): string =>
        withNote(withUnusedPickNote(result, pick, describeModel(categoryModel)), placement.note)

      if (monitorUnstableAgent) {
        return noted(await executeUnstableAgentTask(
          delegateTaskArgs,
          ctx,
          options,
          parentContext,
          agentToUse,
          categoryModel,
          systemContent,
          actualModel,
          fallbackChain,
          followedFrom,
        ))
      }

      if (delegateTaskArgs.items && delegateTaskArgs.items.length > 0) {
        return noted(await executeFanOut(
          delegateTaskArgs,
          ctx,
          options,
          parentContext,
          agentToUse,
          categoryModel,
          systemContent,
          fallbackChain,
          followedFrom,
        ))
      }

      if (runInBackground) {
        return noted(await executeBackgroundTask(
          delegateTaskArgs,
          ctx,
          options,
          parentContext,
          agentToUse,
          categoryModel,
          systemContent,
          fallbackChain,
          followedFrom,
        ))
      }

      return noted(await executeSyncTask(
        delegateTaskArgs,
        ctx,
        options,
        parentContext,
        agentToUse,
        categoryModel,
        systemContent,
        modelInfo,
        fallbackChain,
      ))
    },
  })
  return {
    ...acceptsTaskModelPicks(definition),
    taskModelRows: ({ sessionID }) => readTaskModelRows(withCurrentModels(options), sessionID),
  }
}

function isExplicitSyncRun(runInBackground: unknown): boolean {
  return runInBackground === false || runInBackground === "false"
}
