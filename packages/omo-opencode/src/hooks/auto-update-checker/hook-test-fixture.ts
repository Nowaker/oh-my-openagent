import type { PluginInput } from "@opencode-ai/plugin"
import { mock } from "bun:test"
import { createAutoUpdateCheckerHook } from "./hook"

type HookOptions = Parameters<typeof createAutoUpdateCheckerHook>[1]
type HookDeps = NonNullable<Parameters<typeof createAutoUpdateCheckerHook>[2]>

export const createPluginInput = (): PluginInput => ({
  client: {} as PluginInput["client"],
  directory: "/fixture/project",
  project: {} as PluginInput["project"],
  worktree: "/fixture/project",
  experimental_workspace: { register: () => undefined },
  serverUrl: new URL("https://example.com"),
  $: {} as PluginInput["$"],
})

export function createHook(options: HookOptions = {}, overrides: Partial<HookDeps> = {}) {
  const mocks = {
    showConfigErrorsIfAny: mock(async () => undefined),
    updateAndShowConnectedProvidersCacheStatus: mock(async () => undefined),
    refreshModelCapabilitiesOnStartup: mock(async () => undefined),
    showModelCacheWarningIfNeeded: mock(async () => undefined),
    showLocalDevToast: mock(async () => undefined),
    showVersionToast: mock(async () => undefined),
    runBackgroundUpdateCheck: mock(async () => undefined),
  }

  const hook = createAutoUpdateCheckerHook(
    createPluginInput(),
    { autoUpdate: false, ...options },
    {
      getBundledVersion: () => "3.0.0",
      getCachedVersion: () => "3.0.0",
      getLocalDevVersion: () => null,
      log: () => undefined,
      ...mocks,
      ...overrides,
    },
  )
  return { hook, mocks }
}

export function triggerSessionCreated(
  hook: ReturnType<typeof createAutoUpdateCheckerHook>,
  properties?: { info?: { parentID?: string } },
): void {
  hook.event({ event: { type: "session.created", properties } })
}
