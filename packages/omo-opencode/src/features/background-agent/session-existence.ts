type SessionReader = {
  readonly session: {
    readonly get: (input: {
      readonly path: { readonly id: string }
      readonly query?: { readonly directory?: string }
    }) => Promise<{ readonly data?: unknown; readonly error?: unknown }>
  }
}

export const MIN_SESSION_GONE_POLLS = 3
export type SessionExistenceStatus = "exists" | "missing" | "unknown"

/** Only the server's own not-found answer counts, HTTP 404 or the NotFoundError body, never the words of a message. */
function isSessionNotFoundError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  if ("status" in error && error.status === 404) return true
  return "name" in error && error.name === "NotFoundError"
}

/** A server that cannot be reached, or that answers anything unclear, says nothing about the session. */
export async function checkSessionExistence(
  client: SessionReader,
  sessionID: string,
  directory?: string,
): Promise<SessionExistenceStatus> {
  try {
    const { data, error } = await client.session.get({
      path: { id: sessionID },
      ...(directory ? { query: { directory } } : {}),
    })
    if (data != null) return "exists"
    return isSessionNotFoundError(error) ? "missing" : "unknown"
  } catch (error) {
    return isSessionNotFoundError(error) ? "missing" : "unknown"
  }
}

export async function verifySessionExists(
  client: SessionReader,
  sessionID: string,
  directory?: string,
): Promise<boolean> {
  return (await checkSessionExistence(client, sessionID, directory)) !== "missing"
}
