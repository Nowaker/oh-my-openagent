import { lstatSync, readdirSync, unlinkSync } from "node:fs"
import { dirname, join } from "node:path"
import { log } from "../../shared"
import { getTranscriptDirectory } from "./transcript"

const SESSION_TRANSCRIPT = /^ses_[a-zA-Z0-9]+\.jsonl$/
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000

function removeTranscripts(sessionId?: string): void {
  const name = sessionId === undefined ? undefined : `${sessionId}.jsonl`
  if (name !== undefined && !SESSION_TRANSCRIPT.test(name)) return
  const directory = getTranscriptDirectory()
  try {
    if (!lstatSync(dirname(directory), { throwIfNoEntry: false })?.isDirectory() ||
        !lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return

    const cutoff = Date.now() - RETENTION_MS
    for (const filename of name === undefined ? readdirSync(directory) : [name]) {
      if (!SESSION_TRANSCRIPT.test(filename)) continue
      const path = join(directory, filename)
      try {
        const stats = lstatSync(path, { throwIfNoEntry: false })
        if (stats?.isFile() && (name !== undefined || stats.mtimeMs <= cutoff)) unlinkSync(path)
      } catch (error) {
        log("[transcript] failed to remove session transcript", { path, error })
      }
    }
  } catch (error) {
    log("[transcript] failed to inspect transcript directory", { directory, error })
  }
}

export function expireSessionTranscripts(): void {
  removeTranscripts()
}

export function deleteSessionTranscript(sessionId: string): void {
  removeTranscripts(sessionId)
}
