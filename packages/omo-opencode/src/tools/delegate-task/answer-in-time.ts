const READ_DEADLINE_MS = 5_000

/** A read's answer, or undefined when the server gives none in time. For a wait that is over and must not hang on its last look. */
export async function answerInTime<T>(read: Promise<T>, deadlineMs = READ_DEADLINE_MS): Promise<T | undefined> {
  const deadline = AbortSignal.timeout(deadlineMs)
  const late = Promise.withResolvers<undefined>()
  const stop = () => late.resolve(undefined)
  deadline.addEventListener("abort", stop, { once: true })
  try {
    return await Promise.race([read, late.promise])
  } finally {
    deadline.removeEventListener("abort", stop)
  }
}
