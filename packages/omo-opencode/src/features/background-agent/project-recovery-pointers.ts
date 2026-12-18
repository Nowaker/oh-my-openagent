import { recoveryPointerRunID, recoveryPointerText } from "./parent-wake-run-notice"
import type { ParentWakeSessionMessage } from "./parent-wake-session-message"

type ProjectionPart = NonNullable<ParentWakeSessionMessage["parts"]>[number]

export function projectRecoveryPointers<P extends ProjectionPart, M extends { info: { role: string; sessionID: string }; parts: P[] }>(messages: M[]): M[] {
  const sessionID = messages.at(-1)?.info.sessionID
  if (!sessionID) return messages
  const runIDs = new Set<string>()
  const locations = new Map<M, Set<number>>()
  let last: { message: M; index: number } | undefined
  let count = 0
  const lastAssistant = messages.findLastIndex(message => message.info.sessionID === sessionID && message.info.role === "assistant")
  for (const message of messages.slice(lastAssistant + 1)) {
    if (message.info.role !== "user" || message.info.sessionID !== sessionID) continue
    for (const [index, part] of message.parts.entries()) {
      if (part.type !== "text" || !part.text || part.ignored ||
        typeof part.metadata?.omoParentWake !== "string" || !/^[0-9a-f]{64}$/.test(part.metadata.omoParentWake)) continue
      const ids = part.text.split(/\r?\n\r?\n/).map(recoveryPointerRunID)
      if (!ids.every(id => id !== undefined)) continue
      for (const id of ids) runIDs.add(id)
      const indexes = locations.get(message) ?? new Set<number>()
      indexes.add(index)
      locations.set(message, indexes)
      last = { message, index }
      count++
    }
  }
  if (!last || count < 2) return messages
  const [firstID, ...others] = runIDs
  if (!firstID) return messages
  const text = recoveryPointerText(firstID).replace("\n</system-reminder>",
    `${others.map(id => `\n<resume-run-id>${id}</resume-run-id>`).join("")}\n</system-reminder>`)
  const anchor = last
  return messages.map(message => {
    const indexes = locations.get(message)
    if (!indexes) return message
    return { ...message, parts: message.parts.flatMap((part, index) => {
      if (message === anchor.message && index === anchor.index) return [{ ...part, text, metadata: undefined }]
      return indexes.has(index) ? [] : [part]
    }) }
  })
}
