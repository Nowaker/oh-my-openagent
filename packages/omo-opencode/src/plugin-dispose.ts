import { log } from "./shared"

export type PluginDispose = () => Promise<boolean>

export function createPluginDispose(args: {
  backgroundManager: {
    shutdown: (options: { readonly abortRunningSessions: false }) => void | Promise<void>
  }
  skillMcpManager: {
    disconnectAll: () => Promise<void>
  }
  tuiStateMirror?: {
    stop: () => void
  }
  runningJobsLedger?: {
    shutdown: () => void | Promise<void>
  }
  readonly disposeRuntime?: () => void | Promise<void>
  readonly finishManagerCleanup?: () => boolean
  disposeHooks: () => void
}): PluginDispose {
  const {
    backgroundManager,
    skillMcpManager,
    tuiStateMirror,
    runningJobsLedger,
    disposeRuntime,
    finishManagerCleanup,
    disposeHooks,
  } = args
  let disposePromise: Promise<boolean> | undefined

  return (): Promise<boolean> => {
    disposePromise ??= Promise.resolve().then(async () => {
      let complete = true
      const failed = (stage: string, error: unknown): void => {
        complete = false
        log(`[plugin-dispose] ${stage} error:`, error)
      }

      try {
        await disposeRuntime?.()
      } catch (error) {
        failed("disposeRuntime()", error)
      }
      // Frozen first: the managers below stop the jobs, which must stay recorded for the next process to report lost.
      try {
        await runningJobsLedger?.shutdown()
      } catch (error) {
        failed("runningJobsLedger.shutdown()", error)
      }
      try {
        tuiStateMirror?.stop()
      } catch (error) {
        failed("tuiStateMirror.stop()", error)
      }
      try {
        // OpenCode cancels the runner scope during instance disposal. An SDK abort here would
        // wait for that same instance to finish disposing before its request can run.
        await backgroundManager.shutdown({ abortRunningSessions: false })
      } catch (error) {
        failed("backgroundManager.shutdown()", error)
      }
      try {
        await skillMcpManager.disconnectAll()
      } catch (error) {
        failed("skillMcpManager.disconnectAll()", error)
      }
      try {
        disposeHooks()
      } catch (error) {
        failed("disposeHooks()", error)
      }
      if (!complete) return false
      try {
        return finishManagerCleanup?.() ?? true
      } catch (error) {
        failed("finishManagerCleanup()", error)
        return false
      }
    })
    return disposePromise
  }
}
