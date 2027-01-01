export interface SessionMessagePart {
  type?: string
  text?: string
  tool?: string
  state?: { status?: string; output?: unknown; time?: { end?: number } }
}

export function isVerificationOutputTool(tool: string | undefined): boolean {
  return tool === "task" || tool === "background_output" || tool === "call_omo_agent"
}

export function extractCompletedSdkToolOutput(part: SessionMessagePart, startedAt?: string): string | undefined {
  if (part.type !== "tool" || !isVerificationOutputTool(part.tool) || part.state?.status !== "completed" || typeof part.state.output !== "string") {
    return undefined
  }

  const cutoff = startedAt === undefined ? NaN : Date.parse(startedAt)
  const completedAt = part.state.time?.end
  if (Number.isFinite(cutoff) && (typeof completedAt !== "number" || !Number.isFinite(completedAt) || completedAt < cutoff)) {
    return undefined
  }

  return part.state.output
}
