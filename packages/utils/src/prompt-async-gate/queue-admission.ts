import { dispatchAfterSessionIdle } from "./session-idle-dispatch"
import type { QueuedInternalPrompt } from "./types"

class QueuedPromptRemovedError extends Error {}

export function reserveQueuedPrompt(reserveDispatch: () => Disposable) {
  let hold: Disposable | undefined = reserveDispatch()
  let removed = false
  let validating = false
  let pendingChecks = 0

  function releaseIfSettled(): void {
    if (!removed || validating || pendingChecks !== 0) return
    const reservation = hold
    hold = undefined
    reservation?.[Symbol.dispose]()
  }

  function trackCheck<T>(pending: Promise<T>): Promise<T> {
    pendingChecks++
    return pending.finally(() => {
      pendingChecks--
      releaseIfSettled()
    })
  }

  function finishValidation(): void {
    validating = false
    releaseIfSettled()
  }

  return {
    get removed() {
      return removed
    },
    remove() {
      removed = true
      releaseIfSettled()
    },
    async drain(entry: QueuedInternalPrompt) {
      validating = true
      try {
        const session = entry.client.session
        const status = typeof session?.status === "function" ? session.status.bind(session) : undefined
        const messages = typeof session?.messages === "function" ? session.messages.bind(session) : undefined
        return await dispatchAfterSessionIdle({
          ...entry,
          client: {
            session: {
              status: status && (() => removed ? Promise.resolve(undefined) : trackCheck(status())),
              messages: messages && ((input) => removed ? Promise.resolve(undefined) : trackCheck(messages(input))),
            },
          },
          shouldDispatch: () => {
            if (removed) return false
            const decision = entry.shouldDispatch?.() ?? true
            return typeof decision === "boolean" ? decision : trackCheck(decision).then((allowed) => !removed && allowed)
          },
          admitTransport: entry.admitTransport ? () => !removed && (entry.admitTransport?.() ?? true) : undefined,
          reserveDispatch: () => {
            if (removed) throw new QueuedPromptRemovedError("Prompt queue entry removed before dispatch")
            return reserveDispatch()
          },
          onDispatchStarted: () => {
            finishValidation()
            entry.onDispatchStarted?.()
          },
        })
      } finally {
        finishValidation()
      }
    },
  }
}
