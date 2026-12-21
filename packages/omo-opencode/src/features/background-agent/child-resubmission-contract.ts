import { z } from "zod"

export type ResubmitSelection = { readonly provider: string; readonly model: string; readonly variant?: string }

export const pauseSource = z.object({
  kind: z.enum(["tui", "tool", "api"]),
  sessionID: z.string().optional(),
  sessionTitle: z.string().optional(),
  machine: z.string().optional(),
  tool: z.string().optional(),
  client: z.string().optional(),
})

export const resubmissionRequest = z.object({
  version: z.literal(1),
  expectedPauseAt: z.number().int().nonnegative(),
  expectedPauseSource: pauseSource,
  retryUserID: z.string().min(1),
  refusedAssistantID: z.string().min(1),
  operationID: z.string().uuid(),
  messageID: z.string().min(1),
  selection: z.object({
    agent: z.string().min(1),
    model: z.object({ providerID: z.string().min(1), modelID: z.string().min(1), variant: z.string().optional() }),
  }),
  fence: z.object({
    machineId: z.string().min(1),
    authority: z.object({ kind: z.literal("execution"), epoch: z.literal(0) }),
    deadlineMs: z.number().int().positive(),
  }),
})

export const refusalMessages = {
  stale: "The child’s pause or its waiting turn changed. Inspect the task’s current status.",
  unsafe: "The engine could not safely reuse the original child turn.",
  "competing-input": "The child has other admitted or held input. Resolve it before resubmitting.",
  "agent-change": "The original and retry messages name different agents. Exact resubmission must keep the child’s original agent.",
  "source-changed": "The original prompt changed after admission and nothing was sent. Review the prompt, then resubmit again.",
  "unsupported-route": "The engine rejected this route. The child must keep its original agent and use a supported provider/model different from the refused one. Explicit autoSwitch or autoReturn set to on also blocks exact resubmission.",
  conflict: "The operation or message ID conflicts with an existing engine record. Inspect the child before trying again.",
  "wrong-home": "The engine that received this request is not the child’s execution home.",
  expired: "The engine’s admission deadline passed. Inspect the task before retrying.",
  unverified: "The engine could not verify this child’s local owner or resubmission record.",
  unsupported: "This OpenCode owner does not support exact child resubmission.",
} as const

export const resubmissionReply = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("accepted"), messageID: z.string(), dispatch: z.enum(["pending", "claimed"]) }),
  z.object({ kind: z.literal("refused"), code: z.enum(Object.keys(refusalMessages) as [keyof typeof refusalMessages]) }),
])
