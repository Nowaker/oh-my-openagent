import { readEffectiveAutoSwitchRoute } from "../../plugin/auto-switch"
import { log } from "../../shared/logger"
import { normalizeSDKResponse } from "../../shared/normalize-sdk-response"
import type { OpencodeClient } from "./types"

/** The turn a tool call is made in. The engine adds its route to the tool context when it switched the session. */
export type CallingTurn = { readonly sessionID: string; readonly messageID: string }

const READ_DEADLINE_MS = 2_000

/** Runs a read that a tool call waits for, and ends its request after two seconds. The wait ends then in any case. */
export async function withReadDeadline<T>(read: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const abort = new AbortController()
  const late = Promise.withResolvers<never>()
  const deadline = setTimeout(() => {
    const error = new Error(`no answer in ${READ_DEADLINE_MS} ms`)
    late.reject(error)
    abort.abort(error)
  }, READ_DEADLINE_MS)
  try {
    return await Promise.race([read(abort.signal), late.promise])
  } finally {
    clearTimeout(deadline)
  }
}

/** The provider the calling turn runs on: the engine's route, or else the turn's own message; undefined when unknown. */
export async function readParentProvider(turn: CallingTurn, client: OpencodeClient): Promise<string | undefined> {
  const route = readEffectiveAutoSwitchRoute(turn)
  if (route) return route.providerID
  try {
    const answer = await withReadDeadline(
      async (signal) =>
        await client.session.message?.({ path: { id: turn.sessionID, messageID: turn.messageID }, signal }),
    )
    const { info } = normalizeSDKResponse<{
      info?: { providerID?: string; model?: { providerID?: string } }
    }>(answer, {})
    return info?.providerID ?? info?.model?.providerID
  } catch (error) {
    const { sessionID, messageID } = turn
    log("[task] Could not read the provider of the calling turn", { sessionID, messageID, error: String(error) })
    return undefined
  }
}
