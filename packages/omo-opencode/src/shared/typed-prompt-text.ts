import { z } from "zod"
import { subagentSessions } from "../features/claude-code-session-state"
import { isRealUserTextPart } from "./internal-initiator-marker"

type PromptPart = {
  readonly type: string
  readonly text?: string
  readonly synthetic?: boolean
  readonly ignored?: unknown
  readonly metadata?: unknown
}

/** The Vibeterm deliveries whose text a person wrote. Any other recorded delivery was written by a machine. */
const TYPED_DELIVERIES = new Set(["vibeterm_api_prompt", "vibeterm_api_queue_prompt", "vibeterm_send_there", "voice"])

const METADATA_BLOCK = /^\s*\[vibeterm_metadata\]\r?\n[\s\S]*?\r?\n\[\/vibeterm_metadata\](?:\s*\n---[ \t]*(?=\r?\n))?/

const deliverySchema = z.object({
  vibeterm: z.object({
    schema: z.literal(1),
    provenance: z.object({
      modelText: z.string().min(1),
      entries: z.array(z.object({ key: z.string(), value: z.unknown() })),
    }),
  }),
})
const scalarSchema = z.object({ kind: z.literal("scalar"), value: z.string() })

/** What delivered a part, from the record Vibeterm binds to its text. The text itself proves nothing: anyone can quote it. */
function deliveryCall(text: string, metadata: unknown): string | undefined {
  const record = deliverySchema.safeParse(metadata).data?.vibeterm.provenance
  // Hooks add to a delivered text, so the text the record was written for only has to be in there.
  if (!record || !text.includes(record.modelText)) return undefined
  for (const key of ["call", "source"]) {
    const value = scalarSchema.safeParse(record.entries.find((entry) => entry.key === key)?.value).data?.value
    if (value) return value
  }
  return "unknown"
}

/** The words a person typed into this message: nothing from another session, a notice, or an agent's task prompt. */
export function typedPromptText(sessionID: string | undefined, parts: readonly PromptPart[]): string {
  if (sessionID && subagentSessions.has(sessionID)) return ""
  return parts
    .flatMap((part) => {
      if (!isRealUserTextPart(part) || part.ignored === true) return []
      const call = deliveryCall(part.text, part.metadata)
      if (call === undefined) return [part.text]
      if (!TYPED_DELIVERIES.has(call)) return []
      const typed = part.text.replace(METADATA_BLOCK, "")
      // A person can send on another delivery; the words under its block are not theirs.
      return METADATA_BLOCK.test(typed) ? [] : [typed]
    })
    .join("\n")
}

/** Drops code and dotted names such as `ultrawork.variant`, where a keyword is only mentioned. */
export function removeCodeAndDottedNames(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`]+`/g, "")
    .replace(/[\w-]+(?:\.[\w-]+)+/g, "")
}
