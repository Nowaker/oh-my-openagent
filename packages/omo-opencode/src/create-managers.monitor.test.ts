/// <reference types="bun-types" />

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PluginInput } from "@opencode-ai/plugin"

import { OhMyOpenCodeConfigSchema } from "./config/schema/oh-my-opencode-config"
import { createManagers } from "./create-managers"
import { BASH_BACKGROUND_STARTED_EVENT } from "./features/bash-background"
import type {
  MonitorManager,
  MonitorManagerEvent,
  MonitorOutputQuery,
  MonitorOutputResult,
  MonitorRecord,
  MonitorStartOpts,
} from "./features/monitor"
import type { createMonitorManager } from "./features/monitor"
import { createGoalController } from "./hooks/goal/controller"
import { createModelCacheState } from "./plugin-state"

type CleanupRegistration = {
  shutdown: () => void | Promise<void>
}

const registeredCleanupManagers: CleanupRegistration[] = []
const cleanupCalls: string[] = []
const monitorShutdown = mock(async () => {
  cleanupCalls.push("monitor")
})
let createMonitorManagerOptions: Parameters<typeof createMonitorManager>[0] | undefined

let hasRunningCommand: ((sessionID: string) => boolean) | undefined
let hasActiveGoal: ((sessionID: string) => boolean) | undefined

class MockBackgroundManager {
  private readonly onShutdown?: () => void | Promise<void>

  constructor(config: {
    readonly onShutdown?: () => void | Promise<void>
    readonly hasRunningCommand?: (sessionID: string) => boolean
    readonly hasActiveGoal?: (sessionID: string) => boolean
  }) {
    this.onShutdown = config.onShutdown
    hasRunningCommand = config.hasRunningCommand
    hasActiveGoal = config.hasActiveGoal
  }

  async shutdown(): Promise<void> {
    await this.onShutdown?.()
  }
}

class MockSkillMcpManager {
  constructor(..._args: unknown[]) {}
}

class MockTmuxSessionManager {
  constructor(_ctx: PluginInput, _config: unknown) {}

  async cleanup(): Promise<void> {
    cleanupCalls.push("tmux")
  }
}

const monitorManager: MonitorManager = {
  async start(_opts: MonitorStartOpts): Promise<MonitorRecord> {
    throw new Error("start should not be called in this test")
  },
  async stop(_id: string): Promise<void> {},
  list(_sessionId: string): MonitorRecord[] {
    return []
  },
  listRunning(): MonitorRecord[] {
    return []
  },
  listUndelivered: () => [],
  get(_id: string): MonitorRecord | undefined {
    return undefined
  },
  getOutput(_id: string, _opts: MonitorOutputQuery): MonitorOutputResult {
    return {
      lines: [],
      counters: {
        totalLines: 0,
        matchedLines: 0,
        unmatchedLines: 0,
        droppedMatched: 0,
        droppedUnmatched: 0,
        bytesDropped: 0,
        lastSequence: 0,
      },
    }
  },
  async stopSessionMonitors(_sessionId: string): Promise<void> {},
  handleEvent(_event: MonitorManagerEvent): void {},
  observePart(): void {},
  listBackgroundItems: () => [],
  setWake: () => undefined,
  stopBackgroundItem: async () => undefined,
  shutdown: monitorShutdown,
}

const createMonitorManagerFn = mock((options: Parameters<typeof createMonitorManager>[0]) => {
  createMonitorManagerOptions = options
  return monitorManager
})

function createConfigHandler(): ReturnType<typeof import("./plugin-handlers").createConfigHandler> {
  return async () => {}
}

function initTaskToastManager(): ReturnType<typeof import("./features/task-toast-manager").initTaskToastManager> {
  return {}
}

function registerManagerForCleanup(manager: CleanupRegistration): void {
  registeredCleanupManagers.push(manager)
}

async function runRegisteredCleanup(): Promise<void> {
  await Promise.all(registeredCleanupManagers.splice(0).map((manager) => manager.shutdown()))
}

function createTmuxConfig() {
  return {
    enabled: false,
    layout: "main-vertical" as const,
    main_pane_size: 60,
    main_pane_min_width: 120,
    agent_pane_min_width: 40,
    isolation: "inline" as const,
  }
}

function createContext(directory: string): PluginInput {
  const shell = Object.assign(
    () => {
      throw new Error("shell should not be called in this test")
    },
    {
      braces: () => [],
      escape: (input: string) => input,
      env() {
        return shell
      },
      cwd() {
        return shell
      },
      nothrow() {
        return shell
      },
      throws() {
        return shell
      },
    },
  )

  return {
    project: {
      id: "project-id",
      worktree: directory,
      time: { created: Date.now() },
    },
    directory,
    worktree: directory,
    serverUrl: new URL("http://localhost:4096"),
    $: shell,
    client: {} as PluginInput["client"],
  }
}

function createDeps(): NonNullable<Parameters<typeof createManagers>[0]["deps"]> {
  return {
    BackgroundManagerClass: MockBackgroundManager as typeof import("./features/background-agent").BackgroundManager,
    SkillMcpManagerClass: MockSkillMcpManager as typeof import("./features/skill-mcp-manager").SkillMcpManager,
    TmuxSessionManagerClass: MockTmuxSessionManager as typeof import("./features/tmux-subagent").TmuxSessionManager,
    createMonitorManagerFn,
    initTaskToastManagerFn: initTaskToastManager,
    registerManagerForCleanupFn: registerManagerForCleanup,
    cleanupSessionTeamRunsFn: mock(async () => ({
      cleanedTeamRunIds: [],
      removedLayoutTeamRunIds: [],
      errors: [],
    })) as typeof import("./features/team-mode/team-runtime/session-cleanup").cleanupSessionTeamRuns,
    createConfigHandlerFn: createConfigHandler,
    markServerRunningInProcessFn: mock(() => {}),
  }
}

describe("createManagers monitor", () => {
  beforeEach(() => {
    registeredCleanupManagers.length = 0
    cleanupCalls.length = 0
    createMonitorManagerOptions = undefined
    createMonitorManagerFn.mockClear()
    monitorShutdown.mockClear()
  })

  afterEach(runRegisteredCleanup)

  it("#given monitor is enabled #when managers are created #then it returns a monitor manager", () => {
    const ctx = createContext("/tmp/project")
    const pluginConfig = OhMyOpenCodeConfigSchema.parse({ monitor: { enabled: true } })

    const managers = createManagers({
      ctx,
      pluginConfig,
      tmuxConfig: createTmuxConfig(),
      modelCacheState: createModelCacheState(),
      backgroundNotificationHookEnabled: false,
      deps: createDeps(),
    })

    expect(managers.monitorManager).toBe(monitorManager)
    expect(createMonitorManagerFn).toHaveBeenCalledTimes(1)
    expect(createMonitorManagerOptions).toEqual({
      pluginContext: { client: ctx.client, directory: ctx.directory },
      config: pluginConfig.monitor,
      onBackgroundItemsChanged: expect.any(Function),
    })
  })

  it("#given a session's monitor or background command runs #when the background manager asks #then only that session has one", () => {
    const { bashBackgroundManager } = createManagers({
      ctx: createContext("/tmp/project"),
      pluginConfig: OhMyOpenCodeConfigSchema.parse({ monitor: { enabled: true } }),
      tmuxConfig: createTmuxConfig(),
      modelCacheState: createModelCacheState(),
      backgroundNotificationHookEnabled: false,
      deps: createDeps(),
    })
    const asked = () => ["ses_monitor", "ses_bash", "ses_other"].map((sessionID) => hasRunningCommand?.(sessionID))
    expect(asked()).toEqual([false, false, false])

    const listRunning = spyOn(monitorManager, "listRunning").mockReturnValue([
      { parentSessionId: "ses_monitor" } as MonitorRecord,
    ])
    try {
      void bashBackgroundManager?.handleEvent({
        type: BASH_BACKGROUND_STARTED_EVENT,
        properties: {
          id: "bash_1",
          sessionID: "ses_bash",
          command: "sleep 9",
          outputPath: "/tmp/out",
          timeoutMs: null,
        },
      })
      expect(asked()).toEqual([true, true, false])
    } finally {
      listRunning.mockRestore()
    }
  })

  it("#given sessions with a goal #when the background manager asks #then only an active one counts that the user has not stopped, and none with goals off", () => {
    const directory = mkdtempSync(join(tmpdir(), "omo-goal-"))
    try {
      const goals = createGoalController({ projectDir: directory })
      for (const sessionID of ["ses_active", "ses_paused", "ses_stopped"]) goals.setGoal(sessionID, "Finish the review")
      goals.pauseGoal("ses_paused")
      goals.saveStop("ses_stopped", 1)
      const asked = (config: object) => {
        createManagers({
          ctx: createContext(directory),
          pluginConfig: OhMyOpenCodeConfigSchema.parse(config),
          tmuxConfig: createTmuxConfig(),
          modelCacheState: createModelCacheState(),
          backgroundNotificationHookEnabled: false,
          deps: createDeps(),
        })
        return ["ses_active", "ses_paused", "ses_stopped", "ses_none"].map((sessionID) => hasActiveGoal?.(sessionID))
      }
      expect(asked({ goal: { enabled: true } })).toEqual([true, false, false, false])
      expect(asked({ goal: { enabled: true }, disabled_hooks: ["goal"] })).toEqual([false, false, false, false])
      expect(asked({ goal: { enabled: false } })).toEqual([false, false, false, false])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("#given monitor is enabled #when process cleanup runs #then the monitor and job ledger each shut down once", async () => {
    const { runningJobsLedger } = createManagers({
      ctx: createContext("/tmp/project"),
      pluginConfig: OhMyOpenCodeConfigSchema.parse({ monitor: { enabled: true } }),
      tmuxConfig: createTmuxConfig(),
      modelCacheState: createModelCacheState(),
      backgroundNotificationHookEnabled: false,
      deps: createDeps(),
    })

    if (runningJobsLedger === undefined) throw new Error("Expected a running-jobs ledger")
    const ledgerShutdown = spyOn(runningJobsLedger, "shutdown")
    try {
      await runRegisteredCleanup()
      expect(ledgerShutdown).toHaveBeenCalledTimes(1)
      expect(monitorShutdown).toHaveBeenCalledTimes(1)
      expect(cleanupCalls).toEqual(["tmux", "monitor"])
    } finally {
      ledgerShutdown.mockRestore()
      runningJobsLedger.shutdown()
    }
  })

  it("#given monitor is enabled #when normal background shutdown runs #then the monitor manager shuts down once", async () => {
    const managers = createManagers({
      ctx: createContext("/tmp/project"),
      pluginConfig: OhMyOpenCodeConfigSchema.parse({ monitor: { enabled: true } }),
      tmuxConfig: createTmuxConfig(),
      modelCacheState: createModelCacheState(),
      backgroundNotificationHookEnabled: false,
      deps: createDeps(),
    })

    await managers.backgroundManager.shutdown()

    expect(monitorShutdown).toHaveBeenCalledTimes(1)
    expect(cleanupCalls).toEqual(["tmux", "monitor"])
  })
})
