import { z } from "zod"
import { subagentSessions } from "../features/claude-code-session-state"
import { isRealUserTextPart } from "./internal-initiator-marker"
import { isRecord } from "./record-type-guard"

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

/** What delivered a part, from the record Vibeterm binds to its text. */
function recordedCall(text: string, metadata: unknown): string | undefined {
  const record = deliverySchema.safeParse(metadata).data?.vibeterm.provenance
  // Hooks add to a delivered text, so the text the record was written for only has to be in there.
  if (!record || !text.includes(record.modelText)) return undefined
  for (const key of ["call", "source"]) {
    const value = scalarSchema.safeParse(record.entries.find((entry) => entry.key === key)?.value).data?.value
    if (value) return value
  }
  return undefined
}

function blockCall(block: string): string | undefined {
  return (/^call:[ \t]*(\S.*?)\s*$/m.exec(block) ?? /^source:[ \t]*(\S.*?)\s*$/m.exec(block))?.[1]
}

/**
 * What one text says after its blocks, and whether a machine delivered it (undefined when it names no sender). The blocks
 * it starts with count as much as the record: Vibeterm binds the record of a spawned session's first prompt only after
 * OMO's hooks ran. A block that names no sender, such as a lone profile override, says nothing about the author.
 */
function readDelivery(
  text: string,
  metadata: unknown,
): { readonly machine: boolean | undefined; readonly rest: string } {
  const calls = [recordedCall(text, metadata)]
  let rest = text
  for (let block = METADATA_BLOCK.exec(rest)?.[0]; block; block = METADATA_BLOCK.exec(rest)?.[0]) {
    calls.push(blockCall(block))
    rest = rest.slice(block.length)
  }
  const named = calls.filter((call) => call !== undefined)
  return { machine: named.length === 0 ? undefined : named.some((call) => !TYPED_DELIVERIES.has(call)), rest }
}

/** Marks a text OMO sends for an agent where the internal marker would make other hooks skip the message. */
export const AGENT_TEXT_METADATA = { omoAgentText: true } as const

function isAgentText(metadata: unknown): boolean {
  return isRecord(metadata) && metadata["omoAgentText"] === true
}

/** The words a person typed into this message: nothing from another session, a notice, or an agent's task prompt. */
export function typedPromptText(sessionID: string | undefined, parts: readonly PromptPart[]): string {
  if (sessionID && subagentSessions.has(sessionID)) return ""
  const typed: string[] = []
  // Vibeterm names the sender in a delivery's first text only; a list of its attachments follows as a text of its own.
  let machine = false
  for (const part of parts) {
    const { ignored, metadata } = part
    if (!isRealUserTextPart(part) || ignored === true || isAgentText(metadata)) continue
    const delivery = readDelivery(part.text, metadata)
    machine = delivery.machine ?? machine
    if (!machine && delivery.rest) typed.push(delivery.rest)
  }
  return typed.join("\n")
}

/** Whether a message is only attachments. Those are a person's: a machine's delivery always brings a text. */
export function isAttachmentOnlyPrompt(parts: readonly PromptPart[]): boolean {
  return (
    parts.some(({ type }) => type !== "text") &&
    !parts.some(({ type, text, synthetic }) => type === "text" && synthetic !== true && text?.trim())
  )
}

/**
 * Drops code and dotted names such as `ultrawork.variant`, where a keyword is only mentioned. A capital letter after the
 * dot starts a sentence instead, as in "please ulw.Fix it".
 */
export function removeCodeAndDottedNames(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`]+`/g, "")
    .replace(/[\w-]+(?:\.(?![A-Z])[\w-]+)+/g, "")
}
