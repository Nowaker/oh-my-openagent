export function scheduleDeferredStartupCheck(runCheck: () => void): ReturnType<typeof setTimeout> {
  const timeout = setTimeout(runCheck, 5000)
  timeout.unref?.()
  return timeout
}
