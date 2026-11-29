import type { OhMyOpenCodeConfig } from "./config"
import type { ModelCacheState } from "./plugin-state"
import type { PluginContext, TmuxConfig } from "./plugin/types"

import type { BackgroundManager, SubagentSessionCreatedEvent } from "./features/background-agent"
import type { MonitorManager } from "./features/monitor"
import { BashBackgroundManager, cancelBackgroundJob } from "./features/bash-background"
import { createRunningJobsLedger, type RunningJobsLedger } from "./features/running-jobs"
import type { SkillMcpManager } from "./features/skill-mcp-manager"
import { lookupTeamSession } from "./features/team-mode/team-session-registry"
import type { TuiStateMirror } from "./features/tui-sidebar/mirror-manager"
import { createModelFallbackControllerAccessor } from "./hooks/model-fallback"
import { selectTmuxManagerEnvironmentPredicate, type TmuxSessionManager } from "./features/tmux-subagent"
import * as openclawRuntimeDispatch from "./openclaw/runtime-dispatch"
import type { createConfigHandler } from "./plugin-handlers"
import { log } from "./shared"
import type { ModelFallbackControllerAccessor } from "./hooks/model-fallback"
import { showSkillSecurityNotice } from "./plugin/skill-security-notice"
import { defaultCreateManagersDeps, type CreateManagersDeps } from "./manager-dependencies"

export type Managers = {
  readonly delegationOwner?: "plugin" | "host"
  tmuxSessionManager: TmuxSessionManager
  backgroundManager?: BackgroundManager
  skillMcpManager: SkillMcpManager
  configHandler: ReturnType<typeof createConfigHandler>
  modelFallbackControllerAccessor: ModelFallbackControllerAccessor
  tuiStateMirror?: TuiStateMirror
  monitorManager?: MonitorManager
  bashBackgroundManager?: BashBackgroundManager
  runningJobsLedger?: RunningJobsLedger
  shutdown?: (options?: ManagerShutdownOptions) => Promise<void>
}

export type ManagerShutdownOptions = { readonly abortRunningSessions?: boolean }

export class UnsupportedHostDelegationError extends Error {
  readonly feature = "team_mode" as const

  constructor() {
    super("Legacy team mode requires plugin-owned delegation")
    this.name = "UnsupportedHostDelegationError"
  }
}

export function createManagers(args: {
  ctx: PluginContext
  pluginConfig: OhMyOpenCodeConfig
  tmuxConfig: TmuxConfig
  modelCacheState: ModelCacheState
  backgroundNotificationHookEnabled: boolean
  delegationOwner?: "plugin" | "host"
  runtimeSkillSourceUrl?: string
  deps?: Partial<CreateManagersDeps>
}): Managers {
  const { ctx, pluginConfig, tmuxConfig, modelCacheState, backgroundNotificationHookEnabled, runtimeSkillSourceUrl } =
    args
  if (args.delegationOwner === "host" && pluginConfig.team_mode?.enabled) throw new UnsupportedHostDelegationError()
  const deps = { ...defaultCreateManagersDeps, ...args.deps }
  const unsubscribeSkillDiagnostics = deps.subscribeSkillDiagnosticsFn((diagnostic) =>
    showSkillSecurityNotice(ctx, diagnostic.message, diagnostic.category),
  )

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

  const monitorManager = pluginConfig.monitor?.enabled
    ? deps.createMonitorManagerFn({
        pluginContext: { client: ctx.client, directory: ctx.directory },
        config: pluginConfig.monitor,
        ...(pluginConfig.background_task?.busyParentWakeDelayMs !== undefined
          ? { busyParentWakeDelayMs: pluginConfig.background_task.busyParentWakeDelayMs }
          : {}),
      })
    : undefined

  const cleanupTeamModeRuns = async (): Promise<void> => {
    if (!pluginConfig.team_mode?.enabled) return
    const report = await deps.cleanupSessionTeamRunsFn({
      config: pluginConfig.team_mode,
      tmuxMgr: tmuxSessionManager,
      bgMgr: backgroundManager,
    })
    if (report.cleanedTeamRunIds.length > 0 || report.errors.length > 0) {
      log("[create-managers] team-mode session cleanup complete", report)
    }
  }

  let cleanupPromise: Promise<void> | undefined
  const cleanup = (): Promise<void> => {
    cleanupPromise ??= (async () => {
      unsubscribeSkillDiagnostics()
      tuiStateMirror?.stop()
      await cleanupTeamModeRuns().catch((error) => {
        log("[create-managers] team-mode cleanup error during process shutdown:", error)
      })
      await tmuxSessionManager.cleanup().catch((error) => {
        log("[create-managers] tmux cleanup error during process shutdown:", error)
      })
      await monitorManager?.shutdown().catch((error) => {
        log("[create-managers] monitor cleanup error during process shutdown:", error)
      })
    })()
    return cleanupPromise
  }

  backgroundManager =
    args.delegationOwner === "host"
      ? undefined
      : new deps.BackgroundManagerClass({
          pluginContext: ctx,
          config: pluginConfig.background_task,
          tmuxConfig,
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
          onShutdown: cleanup,
          enableParentSessionNotifications: backgroundNotificationHookEnabled,
          modelFallbackControllerAccessor,
        })

  const parentWakeManager = backgroundManager
  const bashBackgroundManager = parentWakeManager
    ? new BashBackgroundManager({
        cancelJob: (request) => cancelBackgroundJob(ctx.client, ctx.directory, request),
      })
    : undefined
  const runningJobsLedger =
    parentWakeManager && bashBackgroundManager
      ? createRunningJobsLedger({
          backgroundManager: parentWakeManager,
          ...(monitorManager ? { monitorManager } : {}),
          bashBackgroundManager,
        })
      : undefined
  runningJobsLedger?.start()
  // Freezes the ledger before the shutdown's own cancellations empty it, so they stay recorded as lost.
  const ledgerCleanupTarget = runningJobsLedger ? { shutdown: async () => runningJobsLedger.shutdown() } : undefined
  if (ledgerCleanupTarget) deps.registerManagerForCleanupFn(ledgerCleanupTarget)

  if (backgroundManager && pluginConfig.tui?.sidebar?.enabled !== false) {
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
  let shutdownPromise: Promise<void> | undefined
  const shutdown = (options: ManagerShutdownOptions = {}): Promise<void> => {
    shutdownPromise ??= (async () => {
      try {
        try {
          runningJobsLedger?.shutdown()
        } finally {
          await backgroundManager?.shutdown(options)
        }
      } finally {
        try {
          await cleanup()
        } finally {
          deps.unregisterManagerForCleanupFn(cleanupTarget)
          if (ledgerCleanupTarget) deps.unregisterManagerForCleanupFn(ledgerCleanupTarget)
        }
      }
    })()
    return shutdownPromise
  }
  const cleanupTarget = { shutdown }
  deps.registerManagerForCleanupFn(cleanupTarget)
  return {
    delegationOwner: args.delegationOwner ?? "plugin",
    tmuxSessionManager,
    backgroundManager,
    skillMcpManager,
    configHandler,
    modelFallbackControllerAccessor,
    tuiStateMirror,
    monitorManager,
    bashBackgroundManager,
    runningJobsLedger,
    shutdown,
  }
}
