import { log } from "../../shared/logger"
import { isRecord } from "../../shared/record-type-guard"
import type { BackgroundItem } from "../background-agent/background-items"

type Wake = "turn" | "queue"

/** Something that runs items for a session and delivers their results. */
export type BackgroundItemOwner = {
  readonly listBackgroundItems: (sessionID: string) => BackgroundItem[]
  /** Undefined for an item it does not run. `stop`: a person is about to stop it, which changes no choice of theirs. */
  readonly setBackgroundWake: (sessionID: string, id: string, wake: Wake, stop: boolean) => { readonly wake: Wake; readonly late: boolean } | undefined
  /** Whether nothing of the item runs any more, or undefined for one that it does not run. */
  readonly stopBackgroundItem: (sessionID: string, id: string) => Promise<boolean | undefined>
}

/** Changes come in bursts (a task's end alone is several), and one list answers them all. */
const CHANGE_DEBOUNCE_MS = 50

export type BackgroundActivity = {
  /** opencode's `background.list` hook. */
  readonly list: (input: { readonly sessionID: string }, output: { items: BackgroundItem[] }) => Promise<void>
  /** opencode's `background.wake` hook. */
  readonly wake: (
    input: { readonly sessionID: string; readonly id: string; readonly wake: Wake; readonly stop?: boolean },
    output: { wake?: Wake; late?: boolean },
  ) => Promise<void>
  /** opencode's `background.stop` hook, asked for what opencode cannot stop itself. */
  readonly stop: (input: { readonly sessionID: string; readonly id: string }, output: { ended?: boolean }) => Promise<void>
  /** A session's items may have changed. */
  readonly changed: (sessionID: string) => void
}

/**
 * Lists what this plugin runs in the background for opencode's list above the prompt, and switches what an item's
 * result does. Nothing is sent to an opencode that never asked for the list, since it has no route for the change.
 */
export function createBackgroundActivity(options: {
  readonly owners: () => readonly BackgroundItemOwner[]
  /** Tells opencode to list the session's items again. */
  readonly notify: (sessionID: string) => Promise<void>
}): BackgroundActivity {
  /** What opencode was last told or answered, by the sessions it asked about. */
  const shown = new Map<string, string>()
  const pending = new Map<string, ReturnType<typeof setTimeout>>()
  const items = (sessionID: string) => options.owners().flatMap((owner) => owner.listBackgroundItems(sessionID))

  const check = (sessionID: string): void => {
    pending.delete(sessionID)
    const next = JSON.stringify(items(sessionID))
    if (shown.get(sessionID) === next) return
    shown.set(sessionID, next)
    options.notify(sessionID).catch((error: unknown) => {
      log("[background-activity] Could not report changed background items:", { sessionID, error: String(error) })
    })
  }

  return {
    async list({ sessionID }, output) {
      const listed = items(sessionID)
      shown.set(sessionID, JSON.stringify(listed))
      output.items.push(...listed)
    },
    async wake({ sessionID, id, wake, stop }, output) {
      for (const owner of options.owners()) {
        const answer = owner.setBackgroundWake(sessionID, id, wake, stop === true)
        if (!answer) continue
        output.wake = answer.wake
        if (answer.late) output.late = true
        return
      }
    },
    async stop({ sessionID, id }, output) {
      for (const owner of options.owners()) {
        const ended = await owner.stopBackgroundItem(sessionID, id)
        if (ended === undefined) continue
        output.ended = ended
        return
      }
    },
    changed(sessionID) {
      if (!shown.has(sessionID) || pending.has(sessionID)) return
      const timer = setTimeout(() => check(sessionID), CHANGE_DEBOUNCE_MS)
      timer.unref?.()
      pending.set(sessionID, timer)
    },
  }
}

/** The plugin's SDK predates the route, so the call goes through the SDK's own transport, as the cancel route's does. */
export async function reportBackgroundChanged(client: unknown, directory: string, sessionID: string): Promise<void> {
  const internal = isRecord(client) ? client["_client"] : undefined
  const post = isRecord(internal) ? internal["post"] : undefined
  if (typeof post !== "function") throw new Error("this opencode client cannot reach the background routes")
  const response: unknown = await Reflect.apply(post, internal, [{
    url: "/experimental/session/{sessionID}/background/changed",
    path: { sessionID },
    query: { directory },
  }])
  if (isRecord(response) && response["error"] !== undefined) throw new Error(JSON.stringify(response["error"]))
}
