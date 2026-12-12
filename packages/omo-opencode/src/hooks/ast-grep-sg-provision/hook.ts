import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import { join } from "node:path"

import {
  astGrepRuntimeDir,
  findSgBinarySync,
  provisionSgBinary,
  type SgProvisionOptions,
  type SgResolverOptions,
} from "@oh-my-opencode/utils"

import { OwnerWorkAdmissionError, type ReserveOwnerWork } from "../../features/running-jobs/owner-idle"
import { log } from "../../shared"

export interface AstGrepSgProvisionEventInput {
  readonly event: {
    readonly type: string
  }
}

export interface AstGrepSgProvisionDeps {
  readonly arch?: string
  readonly findSgBinary: (options: SgResolverOptions) => string | null
  readonly homeDir: () => string
  readonly log: (message: string, data?: Record<string, unknown>) => void
  readonly platform?: NodeJS.Platform
  readonly provisionSgBinary: (options: SgProvisionOptions) => Promise<string>
  readonly reserveOwnerWork?: ReserveOwnerWork
  readonly schedule: (task: () => Promise<void>) => void
}

type PendingProvision = {
  readonly reservation: Disposable | undefined
  timer?: ReturnType<typeof setTimeout>
}

const provisionedTargets = new Set<string>()

async function runProvision(targetDir: string, deps: Omit<AstGrepSgProvisionDeps, "schedule">): Promise<void> {
  try {
    const binaryPath = await deps.provisionSgBinary({ arch: deps.arch, platform: deps.platform, targetDir })
    deps.log("[ast-grep-sg-provision] Provisioning finished", { binaryPath, targetDir })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    deps.log("[ast-grep-sg-provision] Provisioning failed", { error: message, targetDir })
  }
}

const defaultDeps: Omit<AstGrepSgProvisionDeps, "schedule"> = {
  findSgBinary: findSgBinarySync,
  homeDir: userHomeDir,
  log,
  provisionSgBinary,
}

export function clearAstGrepSgProvisionTargetsForTesting(): void {
  provisionedTargets.clear()
}

export function createAstGrepSgProvisionHook(depsOverride: Partial<AstGrepSgProvisionDeps> = {}) {
  const deps = { ...defaultDeps, ...depsOverride }
  const platform = deps.platform ?? process.platform
  const targetDir = astGrepRuntimeDir(join(deps.homeDir(), ".omo"), platform, deps.arch ?? process.arch)
  let pending: PendingProvision | undefined
  let disposed = false

  function cancelPending(work: PendingProvision): void {
    if (pending !== work) return
    pending = undefined
    if (work.timer !== undefined) clearTimeout(work.timer)
    provisionedTargets.delete(targetDir)
    work.reservation?.[Symbol.dispose]()
  }

  function logEventFailure(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    deps.log("[ast-grep-sg-provision] Event handler failed", { error: message })
  }

  return {
    event(input: AstGrepSgProvisionEventInput): void {
      if (disposed || input.event.type !== "session.created" || provisionedTargets.has(targetDir)) return

      let reservation: Disposable | undefined
      try {
        // The resolver can start a synchronous version probe before provisioning is needed.
        reservation = deps.reserveOwnerWork?.()
        if (deps.findSgBinary({ runtimeDir: targetDir }) !== null) return

        const work: PendingProvision = { reservation }
        pending = work
        reservation = undefined
        provisionedTargets.add(targetDir)

        const start = async (): Promise<void> => {
          if (pending !== work) return
          pending = undefined
          using hold = work.reservation
          await runProvision(targetDir, deps)
        }

        try {
          if (deps.schedule) {
            deps.schedule(start)
          } else {
            work.timer = setTimeout(() => {
              void start().catch(logEventFailure)
            }, 0)
            work.timer.unref?.()
          }
        } catch (error) {
          cancelPending(work)
          throw error
        }
      } catch (error) {
        if (!(error instanceof OwnerWorkAdmissionError)) logEventFailure(error)
      } finally {
        reservation?.[Symbol.dispose]()
      }
    },
    dispose(): void {
      disposed = true
      // An injected scheduler has no cancellation handle; its callback still owns the hold.
      if (pending?.timer !== undefined) cancelPending(pending)
    },
  }
}
