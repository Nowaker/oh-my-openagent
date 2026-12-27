import { execFile } from "node:child_process"
import { readFileSync } from "node:fs"

const PS_TIMEOUT_MS = 2_000

/** What a process has in swap, which `ps` does not say. 0 where that cannot be read. */
function swappedKb(pid: number): number {
  if (process.platform !== "linux") return 0
  try {
    return Number(/^VmSwap:\s+(\d+) kB$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0)
  } catch {
    // It has ended since `ps` listed it.
    return 0
  }
}

/**
 * The memory of whole process groups in MB, by group id: what is resident and, on Linux, what is in swap.
 * On a Mac that is short of memory it can be far too low, since compressed memory does not count as resident.
 * A group is missing when it has ended or nobody could say. Never rejects.
 */
export function groupMemoryMb(groups: readonly number[]): Promise<ReadonlyMap<number, number>> {
  if (process.platform === "win32" || groups.length === 0) return Promise.resolve(new Map())
  return new Promise((resolve) => {
    const read = (error: Error | null, stdout: string) => {
      const kb = new Map<number, number>()
      for (const line of error === null ? stdout.split("\n") : []) {
        const [pid, group, resident] = line.trim().split(/\s+/).map(Number)
        if (pid === undefined || group === undefined || resident === undefined || !groups.includes(group)) continue
        kb.set(group, (kb.get(group) ?? 0) + resident + swappedKb(pid))
      }
      resolve(new Map([...kb].map(([group, size]) => [group, Math.round(size / 1024)])))
    }
    try {
      execFile("ps", ["-A", "-o", "pid=,pgid=,rss="], { encoding: "utf8", timeout: PS_TIMEOUT_MS }, read)
    } catch {
      // spawn throws for some errors, such as too little memory for another process.
      resolve(new Map())
    }
  })
}
