import { createBackgroundActivity, reportBackgroundChanged, type BackgroundActivity, type BackgroundItemOwner } from "./features/background-activity"
import type { OhMyOpenCodeConfig } from "./config"
import type { ModelCacheState } from "./plugin-state"
import type { PluginContext, TmuxConfig } from "./plugin/types"

import type { SubagentSessionCreatedEvent } from "./features/background-agent"
import { BackgroundManager } from "./features/background-agent"
import type { MonitorManager } from "./features/monitor"
import { createMonitorManager } from "./features/monitor"
import { BashBackgroundManager, cancelBackgroundJob } from "./features/bash-background"
import { createRunningJobsLedger, type RunningJobsLedger } from "./features/running-jobs"
import type { ReadOwnerIdleCounts, ReserveOwnerWork } from "./features/running-jobs/owner-idle"
import { SkillMcpManager } from "./features/skill-mcp-manager"
import { cleanupSessionTeamRuns } from "./features/team-mode/team-runtime/session-cleanup"
import { lookupTeamSession } from "./features/team-mode/team-session-registry"
import { TuiStateMirror } from "./features/tui-sidebar/mirror-manager"
import { createGoalController } from "./hooks/goal/controller"
import { createModelFallbackControllerAccessor } from "./hooks/model-fallback"
import { initTaskToastManager } from "./features/task-toast-manager"
import { selectTmuxManagerEnvironmentPredicate, TmuxSessionManager } from "./features/tmux-subagent"
import * as openclawRuntimeDispatch from "./openclaw/runtime-dispatch"
import { registerManagerForCleanup, unregisterManagerForCleanup } from "./features/background-agent/process-cleanup"
import { createConfigHandler } from "./plugin-handlers"
import { log } from "./shared"
import { markServerRunningInProcess } from "./shared/tmux/tmux-utils/server-health"
import type { ModelFallbackControllerAccessor } from "./hooks/model-fallback"
import { subscribeSkillDiagnostics } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader"
import { showSkillSecurityNotice } from "./plugin/skill-security-notice"

type CreateManagersDeps = {
  BackgroundManagerClass: typeof BackgroundManager
  SkillMcpManagerClass: typeof SkillMcpManager
  TmuxSessionManagerClass: typeof TmuxSessionManager
  TuiStateMirrorClass: typeof TuiStateMirror
  createMonitorManagerFn: typeof createMonitorManager
  initTaskToastManagerFn: typeof initTaskToastManager
  registerManagerForCleanupFn: typeof registerManagerForCleanup
  cleanupSessionTeamRunsFn: typeof cleanupSessionTeamRuns
  createConfigHandlerFn: typeof createConfigHandler
  markServerRunningInProcessFn: typeof markServerRunningInProcess
}

const defaultCreateManagersDeps: CreateManagersDeps = {
  BackgroundManagerClass: BackgroundManager,
  SkillMcpManagerClass: SkillMcpManager,
  TmuxSessionManagerClass: TmuxSessionManager,
  TuiStateMirrorClass: TuiStateMirror,
  createMonitorManagerFn: createMonitorManager,
  initTaskToastManagerFn: initTaskToastManager,
  registerManagerForCleanupFn: registerManagerForCleanup,
  cleanupSessionTeamRunsFn: cleanupSessionTeamRuns,
  createConfigHandlerFn: createConfigHandler,
  markServerRunningInProcessFn: markServerRunningInProcess,
}

export type Managers = {
  tmuxSessionManager: TmuxSessionManager
  backgroundManager: BackgroundManager
  skillMcpManager: SkillMcpManager
  configHandler: ReturnType<typeof createConfigHandler>
  modelFallbackControllerAccessor: ModelFallbackControllerAccessor
  tuiStateMirror?: TuiStateMirror
  monitorManager?: MonitorManager
  bashBackgroundManager?: BashBackgroundManager
  runningJobsLedger?: RunningJobsLedger
  backgroundActivity?: BackgroundActivity
  readonly readOwnerIdleCounts?: ReadOwnerIdleCounts
  readonly finishManagerCleanup?: () => boolean
}

export function createManagers(args: {
  ctx: PluginContext
  pluginConfig: OhMyOpenCodeConfig
  tmuxConfig: TmuxConfig
  modelCacheState: ModelCacheState
  backgroundNotificationHookEnabled: boolean
  runtimeSkillSourceUrl?: string
  readonly reserveOwnerWork?: ReserveOwnerWork
  deps?: Partial<CreateManagersDeps>
}): Managers {
  const {
    ctx,
    pluginConfig,
    tmuxConfig,
    modelCacheState,
    backgroundNotificationHookEnabled,
    runtimeSkillSourceUrl,
    reserveOwnerWork,
  } = args
  const deps = { ...defaultCreateManagersDeps, ...args.deps }

  // Only mark the server as in-process when the SDK actually exposes a
  // serverUrl. `tmuxConfig.enabled` alone is not proof of a running server —
  // a vanilla `opencode` session (no `opencode serve`/`opencode web`) leaves
  // `ctx.serverUrl` undefined, and marking it running would make
  // `isServerRunning` short-circuit to true. That bypasses the guard in
  // `createTeamLayout` and lets it spawn tmux panes whose `opencode attach`
  // command then fails because nothing is actually listening on the
  // fallback port (issue #3894).
  if (tmuxConfig.enabled && ctx.serverUrl) {
    deps.markServerRunningInProcessFn()
  }
  const tmuxSessionManager = new deps.TmuxSessionManagerClass(
    ctx,
    tmuxConfig,
    {
      isInsideTmux: selectTmuxManagerEnvironmentPredicate(tmuxConfig.isolation),
    },
    {
      // Team-mode members get their tmux panes from team-layout-tmux, which
      // owns the lifecycle via runtimeState.tmuxLayout. Telling the subagent
      // manager to ignore those sessions prevents the polling loop from racing
      // pane closes against team-layout and stops them from being surfaced
      // twice in the subagent panel.
      shouldSkipSession: (sessionId) => lookupTeamSession(sessionId) !== undefined,
    },
  )
  const modelFallbackControllerAccessor = createModelFallbackControllerAccessor()
  let backgroundManager: BackgroundManager | undefined
  let tuiStateMirror: TuiStateMirror | undefined
  let unsubscribeSkillDiagnostics: (() => void) | undefined
  let managerCleanup: Promise<void> | undefined
  let managerCleanupComplete = false
  const admission = reserveOwnerWork === undefined ? {} : { reserveOwnerWork }

  const backgroundActivity = createBackgroundActivity({
    owners: () => [
      ...(backgroundManager ? [taskItems(backgroundManager)] : []),
      ...(monitorManager ? [monitorItems(monitorManager)] : []),
    ],
    notify: (sessionID) => reportBackgroundChanged(ctx.client, ctx.directory, sessionID),
  })
  const monitorManager = pluginConfig.monitor?.enabled
    ? deps.createMonitorManagerFn({
        pluginContext: { client: ctx.client, directory: ctx.directory },
        config: pluginConfig.monitor,
        onBackgroundItemsChanged: backgroundActivity.changed,
        ...admission,
        ...(pluginConfig.background_task?.busyParentWakeDelayMs !== undefined
          ? { busyParentWakeDelayMs: pluginConfig.background_task.busyParentWakeDelayMs }
          : {}),
      })
    : undefined

  const cleanupTeamModeRuns = async (): Promise<boolean> => {
    if (!pluginConfig.team_mode?.enabled) return true
    const report = await deps.cleanupSessionTeamRunsFn({
      config: pluginConfig.team_mode,
      tmuxMgr: tmuxSessionManager,
      bgMgr: backgroundManager,
    })
    if (report.cleanedTeamRunIds.length > 0 || report.errors.length > 0) {
      log("[create-managers] team-mode session cleanup complete", report)
    }
    return report.errors.length === 0
  }

  const managerCleanupTarget = {
    shutdown: (): Promise<void> => {
      managerCleanup ??= Promise.resolve().then(async () => {
        const stages = [
          ["skill diagnostics", () => unsubscribeSkillDiagnostics?.()],
          ["TUI mirror", () => tuiStateMirror?.stop()],
          ["team-mode", cleanupTeamModeRuns],
          ["tmux", () => tmuxSessionManager.cleanup()],
          ["monitor", () => monitorManager?.shutdown()],
        ] as const
        let complete = true
        for (const [stage, cleanup] of stages) {
          try {
            if ((await cleanup()) === false) complete = false
          } catch (error) {
            complete = false
            log("[create-managers] cleanup error during shutdown", { stage, error })
          }
        }
        managerCleanupComplete = complete
      })
      return managerCleanup
    },
  }
  deps.registerManagerForCleanupFn(managerCleanupTarget)

  const bashBackgroundManager = new BashBackgroundManager({
    cancelJob: (request) => cancelBackgroundJob(ctx.client, ctx.directory, request),
  })
  const goals =
    pluginConfig.goal?.enabled && !pluginConfig.disabled_hooks?.includes("goal")
      ? createGoalController({ projectDir: ctx.directory })
      : undefined
  backgroundManager = new deps.BackgroundManagerClass({
    pluginContext: ctx,
    config: pluginConfig.background_task,
    tmuxConfig,
    ...admission,
    onBackgroundItemsChanged: backgroundActivity.changed,
    hasRunningCommand: (sessionID) =>
      bashBackgroundManager.list(sessionID).length > 0 ||
      monitorManager?.listRunning().some((monitor) => monitor.parentSessionId === sessionID) === true,
    hasActiveGoal: (sessionID) => {
      const goal = goals?.getGoal(sessionID)
      return goal?.status === "active" && goal.stoppedAt === undefined
    },
    onSubagentSessionCreated: async (event: SubagentSessionCreatedEvent) => {
      log("[create-managers] onSubagentSessionCreated callback received", {
        sessionID: event.sessionID,
        parentID: event.parentID,
        title: event.title,
      })

      await tmuxSessionManager.onSessionCreated({
        type: "session.created",
        properties: {
          info: {
            id: event.sessionID,
            parentID: event.parentID,
            title: event.title,
          },
        },
      })

      if (pluginConfig.openclaw) {
        await openclawRuntimeDispatch.dispatchOpenClawEvent({
          config: pluginConfig.openclaw,
          rawEvent: "session.created",
          context: {
            sessionId: event.sessionID,
            projectPath: ctx.directory,
            tmuxPaneId: tmuxSessionManager.getTrackedPaneId?.(event.sessionID) ?? process.env.TMUX_PANE,
          },
        })
      }

      log("[create-managers] onSubagentSessionCreated callback completed")
    },
    onSubagentSessionDeleted: async (event: { sessionID: string }) => {
      log("[create-managers] onSubagentSessionDeleted callback received", {
        sessionID: event.sessionID,
      })

      await tmuxSessionManager.onSessionDeleted(event).catch((error) => {
        log("[create-managers] onSubagentSessionDeleted callback error:", {
          sessionID: event.sessionID,
          error: String(error),
        })
      })
      // A finished background task's monitors end with it.
      await monitorManager?.stopSessionMonitors(event.sessionID).catch((error) => {
        log("[create-managers] stopping a finished child's monitors failed:", {
          sessionID: event.sessionID,
          error: String(error),
        })
      })

      log("[create-managers] onSubagentSessionDeleted callback completed")
    },
    onShutdown: managerCleanupTarget.shutdown,
    enableParentSessionNotifications: backgroundNotificationHookEnabled,
    modelFallbackControllerAccessor,
  })

  const runningJobsLedger = createRunningJobsLedger({
    backgroundManager,
    ...(monitorManager ? { monitorManager } : {}),
    bashBackgroundManager,
    ...admission,
  })
  runningJobsLedger.start()
  // Freezes the ledger before the shutdown's own cancellations empty it, so they stay recorded as lost.
  const ledgerCleanupTarget = { shutdown: async () => runningJobsLedger.shutdown() }
  deps.registerManagerForCleanupFn(ledgerCleanupTarget)

  if (pluginConfig.tui?.sidebar?.enabled !== false) {
    tuiStateMirror = new deps.TuiStateMirrorClass({
      client: ctx.client,
      projectDir: ctx.directory,
      backgroundManager,
    })
    tuiStateMirror.start()
  }

  deps.initTaskToastManagerFn(ctx.client)

  const skillMcpManager = new deps.SkillMcpManagerClass({
    onEnvironmentNotice: (message) => showSkillSecurityNotice(ctx, message),
  })

  const configHandler = deps.createConfigHandlerFn({
    ctx: { directory: ctx.directory, client: ctx.client },
    pluginConfig,
    modelCacheState,
    runtimeSkillSourceUrl,
  })
  unsubscribeSkillDiagnostics = subscribeSkillDiagnostics((diagnostic) =>
    showSkillSecurityNotice(ctx, diagnostic.message, diagnostic.category),
  )
  const countedBackgroundManager = backgroundManager
  return {
    tmuxSessionManager,
    backgroundManager,
    skillMcpManager,
    configHandler,
    modelFallbackControllerAccessor,
    tuiStateMirror,
    monitorManager,
    bashBackgroundManager,
    runningJobsLedger,
    backgroundActivity,
    readOwnerIdleCounts: () => {
      if (managerCleanup !== undefined) return undefined
      const monitors = pluginConfig.monitor?.enabled ? monitorManager?.countOwnerWork?.() : 0
      if (monitors === undefined) return undefined
      return {
        ...countedBackgroundManager.countOwnerWork(),
        monitors,
      }
    },
    finishManagerCleanup: () => {
      if (!managerCleanupComplete) return false
      unregisterManagerForCleanup(managerCleanupTarget)
      unregisterManagerForCleanup(ledgerCleanupTarget)
      return true
    },
  }
}

function taskItems(manager: BackgroundManager): BackgroundItemOwner {
  return {
    listBackgroundItems: (sessionID) => manager.listBackgroundItems(sessionID),
    setBackgroundWake: (sessionID, id, wake, stop) => manager.setResultWake(sessionID, id, wake, stop),
    stopBackgroundItem: (sessionID, id) => manager.stopBackgroundItem(sessionID, id),
  }
}

function monitorItems(manager: MonitorManager): BackgroundItemOwner {
  return {
    listBackgroundItems: (sessionID) => manager.listBackgroundItems(sessionID),
    setBackgroundWake: (sessionID, id, wake, stop) => manager.setWake(sessionID, id, wake, stop),
    stopBackgroundItem: (sessionID, id) => manager.stopBackgroundItem(sessionID, id),
  }
}
