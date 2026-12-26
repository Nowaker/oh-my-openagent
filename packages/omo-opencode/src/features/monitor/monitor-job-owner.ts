import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { readDarwinProcessStart } from "@oh-my-opencode/memory-core/process-start-time"
import { readProcessStart, type ProcessLiveness } from "../background-agent/owner-process-identity"
import type { OwnerProcess } from "../background-agent/task-recovery-store"

/**
 * A process in the words Vibeterm and opencode use for the owner of a background command: the boot it belongs to and its
 * exact start. On Linux those are ours too; on macOS ours know a start only to the second.
 */
async function startOf(pid: number): Promise<ProcessLiveness> {
  if (process.platform !== "darwin") return readProcessStart(pid)
  const start = await readDarwinProcessStart(pid)
  if (start === null) return (await readProcessStart(pid)) === "gone" ? "gone" : "unknown"
  const boot = await (darwinBoot ??= readDarwinBoot())
  return boot ? { start: `kern.bootsessionuuid:${boot}:${start.seconds}.${String(start.microseconds).padStart(6, "0")}` } : "unknown"
}

let darwinBoot: Promise<string | undefined> | undefined
const readDarwinBoot = (): Promise<string | undefined> =>
  promisify(execFile)("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { timeout: 5_000 }).then(
    ({ stdout }) => stdout.trim() || undefined,
    () => undefined,
  )

let current: Promise<OwnerProcess | undefined> | undefined
/** Undefined where this cannot be said. */
export const currentVibetermOwner = (): Promise<OwnerProcess | undefined> =>
  (current ??= startOf(process.pid).then((state) => (typeof state === "object" ? { pid: process.pid, start: state.start } : undefined)))

/** Also when that cannot be said of a process with its pid. */
export async function ownerRuns(owner: OwnerProcess): Promise<boolean> {
  const state = await startOf(owner.pid)
  return state === "unknown" || (typeof state === "object" && state.start === owner.start)
}
