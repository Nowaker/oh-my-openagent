/** A text part as Vibeterm delivers it: a metadata block, the text, and the record bound to both. */
export function vibetermDelivery(call: string, text: string) {
  const block = `[vibeterm_metadata]\ncall: ${call}\n[/vibeterm_metadata]`
  const modelText = `${block}\n\n---\n\n${text}`
  const entries = [{ key: "call", value: { kind: "scalar", value: call } }]
  return {
    type: "text",
    text: modelText,
    metadata: { vibeterm: { schema: 1, provenance: { modelText, block, entries } } },
  }
}
