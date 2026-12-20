import { resolve } from "node:path"
import { z } from "zod"

export type ShellCallIdentity = { readonly sessionID: string; readonly messageID: string; readonly callID: string }
type PendingShell = { readonly command: string; readonly workdir: string | undefined; readonly identity: ShellCallIdentity }

const MAX_PENDING = 256
const shellInput = z.looseObject({ command: z.string(), workdir: z.string().optional() })

/**
 * v2's shell.create.before carries no execution identity, so an agent shell
 * cannot be told apart from a user shell there. The shell tool's own
 * execute.before does carry it: record each pending shell call and hand its
 * identity to the shell creation that runs the same command in the same place.
 */
export function createShellCallLedger() {
  const pending: PendingShell[] = []
  return {
    record(event: {
      readonly tool: string
      readonly sessionID: string
      readonly messageID: string
      readonly id: string
      readonly input: unknown
    }): void {
      if (event.tool !== "shell") return
      const input = shellInput.safeParse(event.input)
      if (!input.success) return
      pending.push({
        command: input.data.command,
        workdir: input.data.workdir,
        identity: { sessionID: event.sessionID, messageID: event.messageID, callID: event.id },
      })
      if (pending.length > MAX_PENDING) pending.shift()
    },
    release(callID: string): void {
      const index = pending.findIndex((entry) => entry.identity.callID === callID)
      if (index !== -1) pending.splice(index, 1)
    },
    claim(command: string, cwd: string): ShellCallIdentity | undefined {
      const index = pending.findIndex(
        (entry) => entry.command === command && (entry.workdir === undefined || resolve(entry.workdir) === resolve(cwd)),
      )
      if (index === -1) return undefined
      const [entry] = pending.splice(index, 1)
      return entry?.identity
    },
  }
}
