import type { AvailableSkill } from "./agents/dynamic-agent-prompt-builder"
import type { HookName, OhMyOpenCodeConfig } from "./config"
import type { LoadedSkill } from "./features/opencode-skill-loader/types"
import type { BackgroundManager } from "./features/background-agent"
import type { MonitorManager } from "./features/monitor"
import type { ReserveOwnerWork } from "./features/running-jobs/owner-idle"
import type { ModelFallbackControllerAccessor } from "./hooks/model-fallback"
import type { PluginContext } from "./plugin/types"
import type { ModelCacheState } from "./plugin-state"

import { createCoreHooks } from "./plugin/hooks/create-core-hooks"
import { createContinuationHooks } from "./plugin/hooks/create-continuation-hooks"
import { createSkillHooks } from "./plugin/hooks/create-skill-hooks"

export type CreatedHooks = ReturnType<typeof createHooks>

type DisposableHook = { dispose?: () => void } | null | undefined

export type DisposableCreatedHooks = {
  claudeCodeHooks?: DisposableHook
  commentChecker?: DisposableHook
  runtimeFallback?: DisposableHook
  readonly goal?: DisposableHook
  atlasHook?: DisposableHook
  todoContinuationEnforcer?: DisposableHook
  autoSlashCommand?: DisposableHook
  anthropicContextWindowLimitRecovery?: DisposableHook
  sessionNotification?: DisposableHook
  autoUpdateChecker?: DisposableHook
  readonly astGrepSgProvision?: DisposableHook
}

export function disposeCreatedHooks(hooks: DisposableCreatedHooks): void {
  hooks.claudeCodeHooks?.dispose?.()
  hooks.commentChecker?.dispose?.()
  hooks.runtimeFallback?.dispose?.()
  hooks.goal?.dispose?.()
  hooks.atlasHook?.dispose?.()
  hooks.todoContinuationEnforcer?.dispose?.()
  hooks.autoSlashCommand?.dispose?.()
  hooks.anthropicContextWindowLimitRecovery?.dispose?.()
  hooks.sessionNotification?.dispose?.()
  hooks.autoUpdateChecker?.dispose?.()
  hooks.astGrepSgProvision?.dispose?.()
}

export function createHooks(args: {
  ctx: PluginContext
  pluginConfig: OhMyOpenCodeConfig
  modelCacheState: ModelCacheState
  backgroundManager: BackgroundManager
  modelFallbackControllerAccessor?: ModelFallbackControllerAccessor
  monitorManager?: MonitorManager
  readonly reserveOwnerWork?: ReserveOwnerWork
  isHookEnabled: (hookName: HookName) => boolean
  safeHookEnabled: boolean
  mergedSkills: LoadedSkill[]
  availableSkills: AvailableSkill[]
}) {
  const {
    ctx,
    pluginConfig,
    modelCacheState,
    backgroundManager,
    modelFallbackControllerAccessor,
    monitorManager,
    reserveOwnerWork,
    isHookEnabled,
    safeHookEnabled,
    mergedSkills,
    availableSkills,
  } = args
  const admission = reserveOwnerWork === undefined ? {} : { reserveOwnerWork }

  const core = createCoreHooks({
    ctx,
    pluginConfig,
    modelCacheState,
    backgroundManager,
    modelFallbackControllerAccessor,
    monitorManager,
    isHookEnabled,
    safeHookEnabled,
    ...admission,
  })

  const continuation = createContinuationHooks({
    ctx,
    pluginConfig,
    isHookEnabled,
    safeHookEnabled,
    backgroundManager,
    ...admission,
  })

  const skill = createSkillHooks({
    ctx,
    pluginConfig,
    isHookEnabled,
    safeHookEnabled,
    mergedSkills,
    availableSkills,
  })

  const hooks = {
    ...core,
    ...continuation,
    ...skill,
  }

  return {
    ...hooks,
    releaseSessionRuntime: async (sessionID: string): Promise<void> => {
      hooks.thinkMode?.releaseSession(sessionID)
      hooks.compactionContextInjector?.releaseSession(sessionID)
      hooks.directoryAgentsInjector?.releaseSession(sessionID)
      hooks.directoryReadmeInjector?.releaseSession(sessionID)
      hooks.rulesInjector?.releaseSession(sessionID)
      hooks.claudeCodeHooks?.releaseSession(sessionID)
      hooks.agentUsageReminder?.releaseSession(sessionID)
      hooks.categorySkillReminder?.releaseSession(sessionID)
      hooks.hephaestusAgentsMdInjector?.releaseSession(sessionID)
      await hooks.interactiveBashSession?.releaseSession(sessionID)
    },
    disposeHooks: (): void => {
      disposeCreatedHooks(hooks)
    },
  }
}
