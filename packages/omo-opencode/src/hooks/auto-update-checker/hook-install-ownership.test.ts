import { afterEach, beforeEach, describe, expect, jest, mock, test } from "bun:test"
import { setImmediate as nextTurn } from "node:timers/promises"
import { createHook, triggerSessionCreated } from "./hook-test-fixture"
import { createBackgroundUpdateCheckRunner } from "./hook/background-update-check"

describe("startup updater ownership", () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  test.each([
    { kind: "success", covered: true, installs: 2, toastKind: "updated" },
    { kind: "nonzero exit", covered: true, installs: 1, toastKind: "available" },
    { kind: "managed sandbox", covered: true, installs: 0, toastKind: "available" },
    { kind: "late direct reap after timeout", covered: false, installs: 1, toastKind: "available" },
    { kind: "priming timeout with no reap", covered: false, installs: 2, toastKind: "available" },
    { kind: "missing receipt", covered: false, installs: 1, toastKind: "available" },
    { kind: "failed observation", covered: false, installs: 1, toastKind: "available" },
  ] as const)(
    "keeps the install outcome and withholds proof only if needed: $kind",
    async ({ kind, covered, installs, toastKind }) => {
      const ownerReleased = Promise.withResolvers<void>()
      const release = mock(() => ownerReleased.resolve())
      const toast = Promise.withResolvers<"updated" | "available">()
      const sandbox = "/fixture/cache/packages/oh-my-openagent@latest"
      const scheduleSandboxRefresh = mock(() => null)
      let reportLateExit: (() => void) | undefined
      const install = mock(async (options?: { readonly workspaceDir?: string; readonly onProcessSettled?: () => void }) => {
        switch (kind) {
          case "success":
            options?.onProcessSettled?.()
            return { success: true }
          case "nonzero exit":
            options?.onProcessSettled?.()
            return { success: false, error: "fixture nonzero exit" }
          case "managed sandbox":
            throw new Error("a managed sandbox must not run a flat-cache install")
          case "priming timeout with no reap":
            if (options?.workspaceDir === "/fixture/config") {
              options.onProcessSettled?.()
              return { success: true }
            }
            return { success: false, timedOut: true, error: "fixture priming install timed out" }
          case "late direct reap after timeout":
            reportLateExit = options?.onProcessSettled
            return { success: false, timedOut: true, error: "fixture install timed out" }
          case "missing receipt":
            return { success: false, error: "fixture install returned without receipt" }
          case "failed observation":
            throw new Error("fixture installer observation failed")
        }
      })
      const runBackgroundUpdateCheck = createBackgroundUpdateCheckRunner({
        existsSync: () => false,
        findPluginEntry: () => ({
          entry: "oh-my-openagent",
          isPinned: false,
          pinnedVersion: null,
          configPath: "/fixture/opencode.json",
        }),
        getCachedVersion: () => "5.0.1",
        getLatestVersion: async () => "5.0.2",
        getModuleHostingWorkspace: () => kind === "managed sandbox" ? sandbox : "/fixture/cache/packages",
        getOpenCodeCacheDir: () => "/fixture/cache",
        getOpenCodeConfigPaths: () => ({
          configDir: "/fixture/config",
          configJson: "/fixture/config/opencode.json",
          configJsonc: "/fixture/config/opencode.jsonc",
          packageJson: "/fixture/config/package.json",
          omoConfig: "/fixture/config/omo.json",
        }),
        syncCachePackageJsonToIntent: () => ({ synced: true, error: null }),
        invalidatePackage: () => true,
        runBunInstallWithDetails: install,
        scheduleSandboxRefresh,
        showAutoUpdatedToast: async () => toast.resolve("updated"),
        showUpdateAvailableToast: async () => toast.resolve("available"),
        log: () => undefined,
      })
      const options = {
        autoUpdate: true,
        reserveOwnerWork: (): Disposable => ({ [Symbol.dispose]: release }),
      }
      const { hook } = createHook(options, { runBackgroundUpdateCheck })

      triggerSessionCreated(hook)
      jest.advanceTimersByTime(5000)

      const outcome = await toast.promise
      expect(install).toHaveBeenCalledTimes(installs)
      expect(outcome).toBe(toastKind)
      if (kind === "managed sandbox") expect(scheduleSandboxRefresh).toHaveBeenCalledWith(sandbox)
      if (kind === "late direct reap after timeout") reportLateExit?.()
      if (covered) {
        await ownerReleased.promise
        expect(release).toHaveBeenCalledTimes(1)
      } else {
        hook.dispose()
        await nextTurn()
        expect(release).not.toHaveBeenCalled()
      }
    },
    2000,
  )
})
