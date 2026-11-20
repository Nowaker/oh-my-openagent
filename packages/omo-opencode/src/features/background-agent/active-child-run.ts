import type { PluginInput } from "@opencode-ai/plugin"
import { z } from "zod"

const capability = z.object({
  version: z.literal(1),
  newOriginMessageID: z.custom<() => string>((value) => typeof value === "function"),
  current: z.custom<(target: ChildRunOrigin) => Promise<{ readonly runID: string } | undefined>>(
    (value) => typeof value === "function",
  ),
  message: z.custom<(input: ChildMessage) => Promise<ChildMessageResult>>((value) => typeof value === "function"),
  interrupt: z.custom<(target: ChildRunTarget) => Promise<{ readonly status: "interrupted" | "stale" }>>(
    (value) => typeof value === "function",
  ),
})

export type ChildRunOrigin = { readonly sessionID: string; readonly originMessageID: string }
type ChildRunTarget = ChildRunOrigin & { readonly runID: string }
type ChildMessage = ChildRunTarget & { readonly deliveryID: string; readonly text: string; readonly signal?: AbortSignal }
type ChildMessageResult =
  | { readonly status: "consumed" | "stale" }
  | { readonly status: "refused"; readonly reason: "turn_end" | "paused" | "conflict" | "capacity" | "aborted" }

export function readChildRunControl(input: PluginInput): z.infer<typeof capability> | undefined {
  const parsed = capability.safeParse("activeChildRun" in input ? input.activeChildRun : undefined)
  return parsed.success ? parsed.data : undefined
}

export class ChildRunControlError extends Error {
  readonly name = "ChildRunControlError"
}
