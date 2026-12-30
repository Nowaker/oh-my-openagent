import { execFile } from "node:child_process"
import { readFileSync } from "node:fs"

const COMMAND_TIMEOUT_MS = 5_000

/** What a command printed, also when it failed; empty when it could not run. */
function outputOf(command: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    try {
      execFile(command, args, { encoding: "utf8", timeout: COMMAND_TIMEOUT_MS }, (_error, stdout) => resolve(stdout))
    } catch {
      // spawn throws for some errors, such as too little memory for another process.
      resolve("")
    }
  })
}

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
 * What processes take on a Mac, compressed and swapped memory included. `ps` leaves that out, so a server of
 * 3.9 GB showed 18 MB there on a Mac that was short of memory.
 */
async function footprintsKb(pids: readonly number[]): Promise<ReadonlyMap<number, number>> {
  if (process.platform !== "darwin" || pids.length === 0) return new Map()
  const output = await outputOf("/usr/bin/footprint", ["-f", "bytes", "--noCategories", ...pids.map(String)])
  const found = output.matchAll(/\[(\d+)\]:.*Footprint: (\d+) B/g)
  return new Map([...found].map(([, pid, bytes]) => [Number(pid), Number(bytes) / 1024]))
}

/**
 * The memory of whole process groups in MB, by group id, with what is swapped or compressed. A group is
 * missing when it has ended or nobody could say. Never rejects.
 */
export async function groupMemoryMb(groups: readonly number[]): Promise<ReadonlyMap<number, number>> {
  if (process.platform === "win32" || groups.length === 0) return new Map()
  const members = (await outputOf("ps", ["-A", "-o", "pid=,pgid=,rss="])).split("\n").flatMap((line) => {
    const [pid, group, resident] = line.trim().split(/\s+/).map(Number)
    if (pid === undefined || group === undefined || resident === undefined || !groups.includes(group)) return []
    return [{ pid, group, resident }]
  })
  const footprints = await footprintsKb(members.map(({ pid }) => pid))
  const kb = new Map<number, number>()
  for (const { pid, group, resident } of members) {
    kb.set(group, (kb.get(group) ?? 0) + (footprints.get(pid) ?? resident + swappedKb(pid)))
  }
  return new Map([...kb].map(([group, size]) => [group, Math.round(size / 1024)]))
}
