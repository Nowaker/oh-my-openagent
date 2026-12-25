import { log } from "../../shared"
import { isRecord } from "../../shared/record-type-guard"
import { ABORT_TIMEOUT_MS } from "./constants"

function getAbortResponseError(response: unknown): unknown | undefined {
  if (!isRecord(response)) return undefined
  const error = response.error
  return error === undefined || error === null ? undefined : error
}

/** `onTimeout` runs when the timeout ends the wait. What it returns runs once the request is answered after all, with whether that aborted the session. */
export async function abortWithTimeout(
  client: { readonly session: { abort(request: { readonly path: { readonly id: string } }): Promise<unknown> } },
  sessionID: string,
  timeoutMs = ABORT_TIMEOUT_MS,
  onTimeout?: () => (aborted: boolean) => void,
): Promise<boolean> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined

  try {
    const answer = client.session.abort({ path: { id: sessionID } }).then(
      (response) => {
        const error = getAbortResponseError(response)
        if (error !== undefined) {
          log("[background-agent] Session abort returned an error response:", {
            sessionID,
            error,
          })
          return "failed" as const
        }
        return "aborted" as const
      },
      (error) => {
        log("[background-agent] Session abort failed:", {
          sessionID,
          error,
        })
        return "failed" as const
      },
    )
    const result = await Promise.race([
      answer,
      new Promise<"timed_out">((resolve) => {
        timeoutHandle = setTimeout(() => {
          resolve("timed_out")
        }, timeoutMs)
      }),
    ])

    if (result === "timed_out") {
      log("[background-agent] Session abort timed out; continuing cleanup:", {
        sessionID,
        timeoutMs,
      })
      const onLateAnswer = onTimeout?.()
      if (onLateAnswer) void answer.then((late) => onLateAnswer(late === "aborted"))
      return false
    }

    return result === "aborted"
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle)
    }
  }
}
