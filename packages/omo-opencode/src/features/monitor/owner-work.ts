import type { log } from "../../shared"
import type { MonitoredProcess } from "./process"

export class MonitorOwnerWork {
  private readonly pending = new Set<Promise<void>>()

  constructor(
    private readonly reserve: (() => Disposable) | undefined,
    private readonly logger: typeof log,
  ) {}

  count(): number {
    return this.pending.size
  }

  async waitForShutdown(): Promise<void> {
    if (this.reserve) await Promise.all(this.pending)
  }

  begin() {
    const hold = this.reserve?.()
    const finished = Promise.withResolvers<void>()
    const outputFinished = Promise.withResolvers<void>()
    this.pending.add(finished.promise)

    const release = () => {
      hold?.[Symbol.dispose]()
      this.pending.delete(finished.promise)
      finished.resolve()
    }

    return {
      finishOutput: () => outputFinished.resolve(),
      observeProcess: (child: MonitoredProcess | undefined, monitorId: string | undefined) => {
        if (!child) {
          release()
          return
        }
        void Promise.all([child.reaped, outputFinished.promise]).then(release).catch((error) => {
          this.logger("[monitor] Owner work could not be proved settled", { monitorId, error })
        })
      },
    }
  }
}
