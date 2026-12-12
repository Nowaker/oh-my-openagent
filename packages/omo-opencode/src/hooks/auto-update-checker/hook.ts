import type { PluginInput } from "@opencode-ai/plugin"
import { isRecord } from "@oh-my-opencode/utils"
import { OwnerWorkAdmissionError } from "../../features/running-jobs/owner-idle"
import { log } from "../../shared/logger"
import type { AutoUpdateCheckerOptions, TrackStartupWork } from "./types"
import { getBundledVersion, getCachedVersion, getLocalDevVersion } from "./checker"
import { runBackgroundUpdateCheck } from "./hook/background-update-check"
import { trackLoadedPluginSandbox } from "./checker/sandbox-refresh"
import { scheduleDeferredStartupCheck } from "./hook/deferred-startup-check"
import { showConfigErrorsIfAny } from "./hook/config-errors-toast"
import { updateAndShowConnectedProvidersCacheStatus } from "./hook/connected-providers-status"
import { refreshModelCapabilitiesOnStartup } from "./hook/model-capabilities-status"
import { showModelCacheWarningIfNeeded } from "./hook/model-cache-warning"
import { showLocalDevToast, showVersionToast } from "./hook/startup-toasts"
import { ignoreToastError } from "./hook/ignore-toast-error"

interface AutoUpdateCheckerDeps {
  getBundledVersion?: typeof getBundledVersion
  getCachedVersion: typeof getCachedVersion
  getLocalDevVersion: typeof getLocalDevVersion
  showConfigErrorsIfAny: typeof showConfigErrorsIfAny
  updateAndShowConnectedProvidersCacheStatus: typeof updateAndShowConnectedProvidersCacheStatus
  refreshModelCapabilitiesOnStartup: typeof refreshModelCapabilitiesOnStartup
  showModelCacheWarningIfNeeded: typeof showModelCacheWarningIfNeeded
  showLocalDevToast: typeof showLocalDevToast
  showVersionToast: typeof showVersionToast
  runBackgroundUpdateCheck: typeof runBackgroundUpdateCheck
  log: typeof log
  /** Registers the exit-time sandbox refresh for this process (see checker/sandbox-refresh.ts). */
  trackLoadedPluginSandbox?: () => void
}

const defaultDeps: AutoUpdateCheckerDeps = {
  getBundledVersion,
  getCachedVersion,
  getLocalDevVersion,
  showConfigErrorsIfAny,
  updateAndShowConnectedProvidersCacheStatus,
  refreshModelCapabilitiesOnStartup,
  showModelCacheWarningIfNeeded,
  showLocalDevToast,
  showVersionToast,
  runBackgroundUpdateCheck,
  log,
  trackLoadedPluginSandbox: () => trackLoadedPluginSandbox(),
}

const getParentID = (properties: unknown): string | undefined => {
  if (!isRecord(properties)) return undefined

  const { info } = properties
  if (!isRecord(info)) return undefined

  const { parentID } = info
  return typeof parentID === "string" && parentID.length > 0 ? parentID : undefined
}

export function createAutoUpdateCheckerHook(
  ctx: PluginInput,
  options: AutoUpdateCheckerOptions = {},
  deps: AutoUpdateCheckerDeps = defaultDeps,
) {
  const {
    showStartupToast = true,
    isSisyphusEnabled = false,
    autoUpdate = true,
    modelCapabilities,
    reserveOwnerWork,
  } = options
  const isCliRunMode = process.env.OPENCODE_CLI_RUN_MODE === "true"
  deps.trackLoadedPluginSandbox?.()

  const getToastMessage = (isUpdate: boolean, latestVersion?: string): string => {
    if (isSisyphusEnabled) {
      return isUpdate
        ? `Sisyphus on steroids is steering OpenCode.\nv${latestVersion} available. Restart to apply.`
        : "Sisyphus on steroids is steering OpenCode."
    }
    return isUpdate
      ? `OpenCode is now on Steroids. oMoMoMoMo...\nv${latestVersion} available. Restart OpenCode to apply.`
      : "OpenCode is now on Steroids. oMoMoMoMo..."
  }

  let started = false
  let disposed = false
  let cancelStartup: (() => void) | undefined

  async function runStartupCheck(owner?: {
    readonly trackWork: TrackStartupWork
    readonly markOwnerCoverageUnknown: () => void
  }): Promise<void> {
    const bundledVersion = deps.getBundledVersion?.()
    const localDevVersion = deps.getLocalDevVersion(ctx.directory)
    // The banner reflects the loaded build, while the updater compares the cached install to npm.
    const displayVersion = localDevVersion ?? bundledVersion ?? deps.getCachedVersion()

    await deps.showConfigErrorsIfAny(ctx)
    await deps.updateAndShowConnectedProvidersCacheStatus(ctx, owner?.trackWork)
    await deps.refreshModelCapabilitiesOnStartup(modelCapabilities, owner?.trackWork)
    await deps.showModelCacheWarningIfNeeded(ctx)

    if (localDevVersion) {
      if (showStartupToast) {
        deps.showLocalDevToast(ctx, displayVersion, isSisyphusEnabled).catch(ignoreToastError)
      }
      deps.log("[auto-update-checker] Local development mode")
      return
    }

    if (showStartupToast) {
      deps.showVersionToast(ctx, displayVersion, getToastMessage(false)).catch(ignoreToastError)
    }

    const update = owner ? { autoUpdate, markOwnerCoverageUnknown: owner.markOwnerCoverageUnknown } : autoUpdate
    await deps.runBackgroundUpdateCheck(ctx, update, getToastMessage).catch((err) => {
      deps.log("[auto-update-checker] Background update check failed:", err)
    })
  }

  return {
    event: ({ event }: { event: { type: string; properties?: unknown } }) => {
      if (event.type !== "session.created") return
      if (isCliRunMode) return
      if (disposed || started || cancelStartup) return
      if (getParentID(event.properties)) return

      let reservation: Disposable | undefined
      try {
        reservation = reserveOwnerWork?.()
      } catch (error) {
        if (error instanceof OwnerWorkAdmissionError) return
        throw error
      }

      try {
        const timeout = scheduleDeferredStartupCheck(() => {
          cancelStartup = undefined
          started = true
          const work: Promise<unknown>[] = []
          let ownerCoverageKnown = true
          const owner = reservation
            ? {
                trackWork(promise: Promise<unknown>) {
                  work.push(promise)
                },
                markOwnerCoverageUnknown() {
                  ownerCoverageKnown = false
                },
              }
            : undefined
          void runStartupCheck(owner)
            .finally(async () => {
              if (!reservation) return
              // A status deadline does not settle the cache work that can still write after it.
              await Promise.allSettled(work)
              if (!ownerCoverageKnown) {
                deps.log("[auto-update-checker] Retaining owner reservation: installer shutdown was not confirmed")
                return
              }
              reservation[Symbol.dispose]()
            })
            .catch((error) => deps.log("[auto-update-checker] Deferred startup check failed:", error))
        })
        cancelStartup = () => {
          clearTimeout(timeout)
          reservation?.[Symbol.dispose]()
        }
      } catch (error) {
        reservation?.[Symbol.dispose]()
        throw error
      }
    },
    dispose() {
      disposed = true
      const cancel = cancelStartup
      cancelStartup = undefined
      cancel?.()
    },
  }
}
