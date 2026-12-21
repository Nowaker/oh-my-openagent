const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
const timePrefix = /^msg_([0-9a-f]{12})/
const timeMask = 0xffffffffffffn
let last = 0n

// OpenCode encodes milliseconds and a sequence in 48 bits, then appends 14 base62 characters.
export function ascendingResubmissionMessageId(history: readonly string[]): string | undefined {
  let value = (BigInt(Date.now()) * 0x1000n + 1n) & timeMask
  if (value <= last) value = last + 1n
  for (const id of history) {
    const prefix = timePrefix.exec(id)?.[1]
    if (!prefix) continue
    const existing = BigInt(`0x${prefix}`)
    if (value <= existing) value = existing + 1n
  }
  if (value > timeMask) return undefined
  const suffix = Array.from(crypto.getRandomValues(new Uint8Array(14)), (byte) => alphabet[byte % 62]).join("")
  const id = `msg_${value.toString(16).padStart(12, "0")}${suffix}`
  if (history.some((existing) => existing >= id)) return undefined
  last = value
  return id
}
