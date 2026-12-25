import { z } from "zod"
import type { MonitorWake } from "./types"

/**
 * Where a host publishes its notice sink. Vibeterm's spawn plugin publishes one so an idle session's monitor event
 * goes through its delivery inbox, which holds a turn-starting notice at the machine's working-session cap, instead of
 * starting a turn directly.
 */
export const HOST_NOTICE_SINK_KEY = "__vibetermMonitorNoticeV1"

export type HostNoticeInput = {
  readonly sessionID: string
  /** Stable per batch: the host treats a repeated key as the same notice. */
  readonly key: string
  readonly text: string
  /** Only for a host that `queues`: another one starts a turn whatever this says. */
  readonly wake?: MonitorWake
}

/**
 * `accepted`: the host owns delivery from here. `direct`: the host does not deliver to this session, so the injector
 * prompts it itself. `retry`: nothing was queued; the injector keeps the batch and tries again. `drop`: the host will
 * never take this batch; the injector logs why and forgets it, and never prompts the session with it.
 */
export type HostNoticeResult =
  | { readonly kind: "accepted" }
  | { readonly kind: "direct" }
  | { readonly kind: "retry"; readonly error: string }
  | { readonly kind: "drop"; readonly code: string; readonly error: string }

export type HostNoticeSink = {
  readonly deliver: (input: HostNoticeInput) => Promise<HostNoticeResult>
  /** The host stores a queued notice without starting a turn, and can change one that waits with it. */
  readonly queues?: boolean
  /** False when the notice no longer waits with the host. */
  readonly setWake?: (input: { readonly sessionID: string; readonly key: string; readonly wake: MonitorWake }) => boolean
}

const resultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("accepted") }),
  z.object({ kind: z.literal("direct") }),
  z.object({ kind: z.literal("retry"), error: z.string() }),
  z.object({ kind: z.literal("drop"), code: z.string(), error: z.string() }),
])

export function hostNoticeSink(): HostNoticeSink | null {
  const published: unknown = Reflect.get(globalThis, HOST_NOTICE_SINK_KEY)
  if (typeof published !== "object" || published === null) return null
  const deliver: unknown = Reflect.get(published, "deliver")
  if (typeof deliver !== "function") return null
  const setWake: unknown = Reflect.get(published, "setWake")
  return {
    ...(Reflect.get(published, "queues") === true && typeof setWake === "function"
      ? { queues: true, setWake: (input: unknown) => Reflect.apply(setWake, published, [input]) === true }
      : {}),
    deliver: async (input) => {
      const answer: unknown = await Reflect.apply(deliver, published, [input])
      const parsed = resultSchema.safeParse(answer)
      return parsed.success
        ? parsed.data
        : { kind: "retry", error: `unrecognized host answer: ${JSON.stringify(answer)}` }
    },
  }
}
