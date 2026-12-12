export type SessionTimeoutMap = Map<string, { cancel(): void }>

export function scheduleSessionTimeout(
  timeouts: SessionTimeoutMap,
  sessionID: string,
  { delay, run, hold }: { delay: number; run: () => Promise<void>; hold?: Disposable },
): void {
  clearSessionTimeout(timeouts, sessionID)
  let handle: ReturnType<typeof setTimeout>
  const timer = {
    cancel() {
      using reservation = hold
      clearTimeout(handle)
    },
  }
  timeouts.set(sessionID, timer)
  try {
    handle = setTimeout(async () => {
      if (timeouts.get(sessionID) !== timer) return
      timeouts.delete(sessionID)
      using reservation = hold
      await run()
    }, delay)
  } catch (error) {
    timeouts.delete(sessionID)
    hold?.[Symbol.dispose]()
    throw error
  }
}

export function clearSessionTimeout(timeouts: SessionTimeoutMap, sessionID: string): void {
  const timer = timeouts.get(sessionID)
  timeouts.delete(sessionID)
  timer?.cancel()
}

export function clearAllSessionTimeouts(timeouts: SessionTimeoutMap): void {
  for (const sessionID of timeouts.keys()) clearSessionTimeout(timeouts, sessionID)
}
