import type { ReserveOwnerWork } from "../../features/running-jobs/owner-idle"

export type PendingWatchdog = {
  readonly timer: ReturnType<typeof setTimeout> | number
  readonly hold?: Disposable
}

type Watchdogs = Map<string, PendingWatchdog>

function replacePendingWatchdog(watchdogs: Watchdogs, sessionID: string, next?: PendingWatchdog): void {
  const previous = watchdogs.get(sessionID)
  if (previous) clearTimeout(previous.timer)
  if (next) watchdogs.set(sessionID, next)
  else watchdogs.delete(sessionID)
  previous?.hold?.[Symbol.dispose]()
}

export function cancelPendingWatchdog(watchdogs: Watchdogs, sessionID: string): void {
  replacePendingWatchdog(watchdogs, sessionID)
}

export function armWatchdog(
  watchdogs: Watchdogs,
  sessionID: string,
  options: {
    readonly delayMs: number
    readonly reserveOwnerWork?: ReserveOwnerWork
    readonly onExpire: () => Promise<void>
  },
): void {
  const hold = options.reserveOwnerWork?.()
  let timer: ReturnType<typeof setTimeout>
  try {
    timer = setTimeout(async () => {
      if (watchdogs.get(sessionID) !== pending) return
      watchdogs.delete(sessionID)
      // Once fired, only this callback owns the hold. A cancellation can touch
      // a newly armed timer, but must not release work that's passed this edge.
      using firingHold = hold
      await options.onExpire()
    }, options.delayMs)
  } catch (error) {
    hold?.[Symbol.dispose]()
    throw error
  }

  const pending = { timer, hold }
  replacePendingWatchdog(watchdogs, sessionID, pending)
}
