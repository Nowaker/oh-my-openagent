import { randomUUID } from "node:crypto"
import { linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { hostname } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { log } from "../../shared"
import type { OwnerProcess } from "../background-agent/task-recovery-store"
import { getDataDir } from "../../shared/data-path"
import { currentVibetermOwner, ownerRuns } from "./monitor-job-owner"

/**
 * What is kept about one monitor, so its command can outlive this process and a later one takes it up again.
 *
 * The files are those Vibeterm's shell shares with opencode about a background command (`_lib/vibeterm-shell/job.ts` in
 * opencode-tools), in a directory of their own, because opencode takes up everything in its own one itself:
 *
 *   job.json     written here: what runs, whose it is, and how far its events were delivered.
 *   handle.json  the shell's: the command goes on without us, and how to follow or stop it. A shell that writes none
 *                runs a monitor that ends with this process, as ever.
 *   remarks.json the shell's: where words of its own are in what it hands on of the output, written before they are.
 *   result.json  the shell's: how it ended.
 *
 * Nothing is kept unless Vibeterm's collector says that it looks after this directory: it holds the time limit and
 * finishes a stop while nobody follows the command.
 */
const PROTOCOL = 3
/** Tells the shell where the record is. */
export const SHELL_JOB_DIR_ENV = "OPENCODE_SHELL_JOB_DIR"

const jobSchema = z.object({
  version: z.literal(PROTOCOL),
  id: z.string().min(1),
  sessionID: z.string().min(1),
  command: z.string(),
  label: z.string(),
  /** "stopping" is stored before the stop is sent: a shell that is told to end while it says "background" leaves the command running. */
  state: z.enum(["background", "stopping"]),
  stopReason: z.enum(["cancelled", "timeout"]).optional(),
  /** A person ended it from the list. The session is told of that end, as the agent still waits for events. */
  stoppedByPerson: z.literal(true).optional(),
  /** The person's choice for its events. Vibeterm's collector opens no session for one that is queued. */
  wake: z.enum(["turn", "queue"]).optional(),
  startedAt: z.number(),
  timeoutMs: z.number().nullable(),
  /** The one pattern its events match; the empty one matches every line. */
  notify: z.array(z.string()).length(1),
  /** The last batch made, whose number is not used again, and the bytes of the command's output up to the last line delivered. */
  lines: z.object({ sequence: z.number().int().nonnegative(), bytes: z.number().int().nonnegative() }),
  eventsDelivered: z.number().int().nonnegative(),
  outputFile: z.string().optional(),
  machine: z.string(),
  /** The process that reports its events; null once it let go. */
  owner: z.object({ pid: z.number().int().positive(), start: z.string().min(1) }).nullable(),
})
export type MonitorJobInfo = z.infer<typeof jobSchema>

const handleSchema = z.object({ version: z.literal(PROTOCOL), attach: z.array(z.string()).min(1), stop: z.array(z.string()).min(1) })
const resultSchema = z.object({ version: z.literal(PROTOCOL), kind: z.enum(["exit", "lost"]), stopReason: z.literal("timeout").optional() })

const remarksSchema = z.object({ version: z.literal(PROTOCOL), places: z.array(z.object({ from: z.number(), to: z.number() })) })
/** Who is taking a monitor up at the moment; `id` tells two turns of one process apart. */
const turnSchema = z.object({ pid: z.number().int().positive(), start: z.string().min(1), id: z.string() })

const machine = () => process.env["VIBETERM_MACHINE_ID"] || hostname()
export const monitorJobsRoot = (): string => join(getDataDir(), "opencode", "monitor-jobs")

/** How often the collector says that it looks after a directory, five times over (`_lib/vibeterm-shell/readiness.ts`). */
const SWEPT_FRESH_MS = 5 * 60_000

/** This process as the owner of a record, when records are of use here. */
export async function monitorJobOwner(root = monitorJobsRoot()): Promise<OwnerProcess | undefined> {
  const swept = statSync(`${root}.swept`, { throwIfNoEntry: false })?.mtimeMs
  return swept !== undefined && Date.now() - swept < SWEPT_FRESH_MS ? currentVibetermOwner() : undefined
}

function read<S extends z.ZodType>(path: string, schema: S): z.output<S> | undefined {
  try {
    const parsed = schema.safeParse(JSON.parse(readFileSync(path, "utf8")))
    return parsed.success ? parsed.data : undefined
  } catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && "code" in error)) return undefined
    throw error
  }
}

function textOf(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8")
  } catch (error) {
    if (error instanceof Error && "code" in error) return undefined
    throw error
  }
}

/** Without a record nothing here does anything, and the monitor ends with this process. */
export class MonitorJob {
  readonly dir: string
  /** The session knows that it ended. */
  told = false

  constructor(
    readonly id: string,
    private readonly root = monitorJobsRoot(),
  ) {
    this.dir = join(root, id)
  }

  info(): MonitorJobInfo | undefined {
    return read(join(this.dir, "job.json"), jobSchema)
  }

  /** How to follow the command, once it can go on without this process. */
  attach(): readonly string[] | undefined {
    return read(join(this.dir, "handle.json"), handleSchema)?.attach
  }

  remarks(): readonly { readonly from: number; readonly to: number }[] {
    return read(join(this.dir, "remarks.json"), remarksSchema)?.places ?? []
  }

  /** Whether the command goes on when this process ends. */
  survives(): boolean {
    return this.attach() !== undefined && this.info()?.state === "background"
  }

  /** What the command's own exit does not say: its time ran out while nobody followed it, or nothing knows how it ended. */
  end(): "timeout" | "lost" | undefined {
    const result = read(join(this.dir, "result.json"), resultSchema)
    if (this.info()?.stopReason === "timeout") return "timeout"
    return result?.stopReason ?? (result?.kind === "lost" ? "lost" : undefined)
  }

  /** Whether the command is over, as far as anything says. Its shell can end before that. */
  ended(): boolean {
    return this.attach() === undefined || read(join(this.dir, "result.json"), resultSchema) !== undefined
  }

  create(info: Omit<MonitorJobInfo, "version" | "state" | "stopReason" | "stoppedByPerson" | "wake" | "lines" | "eventsDelivered" | "machine">): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    this.write({ ...info, version: PROTOCOL, state: "background", lines: { sequence: 0, bytes: 0 }, eventsDelivered: 0, machine: machine() })
  }

  queued(sequence: number): void {
    const info = this.info()
    if (info) this.write({ ...info, lines: { ...info.lines, sequence } })
  }

  /** `bytes`: up to the end of the last line the session has now. */
  delivered(events: number, bytes: number | undefined, end: boolean): void {
    this.told ||= end
    const info = this.info()
    if (!info) return
    this.write({ ...info, lines: { ...info.lines, bytes: bytes ?? info.lines.bytes }, eventsDelivered: info.eventsDelivered + events })
  }

  release(): void {
    this.update({ owner: null })
  }

  private update(change: Partial<MonitorJobInfo>): void {
    const info = this.info()
    if (info) this.write({ ...info, ...change })
  }

  switched(wake: NonNullable<MonitorJobInfo["wake"]>): void {
    this.update({ wake })
  }

  stopping(stopReason: NonNullable<MonitorJobInfo["stopReason"]>, byPerson = false): void {
    if (this.info()?.state === "background") this.update({ state: "stopping", stopReason, ...(byPerson ? { stoppedByPerson: true } : {}) })
  }

  /**
   * Forgets a command that ended. One whose shell was cut off before it wrote down the end stays on record: Vibeterm's
   * collector finishes the stop from there.
   */
  settle(): void {
    if (!this.ended()) return
    rmSync(this.dir, { recursive: true, force: true })
  }

  /** Makes this process the one that reports the events, if none does. Two that try at once cannot both succeed. */
  async claim(): Promise<MonitorJobInfo | undefined> {
    const owner = await currentVibetermOwner()
    if (!owner) return undefined
    const turn = join(this.dir, "claiming")
    const mine = JSON.stringify({ ...owner, id: randomUUID() })
    // It gets its name once it says whose it is.
    const partial = `${turn}.${randomUUID()}`
    try {
      writeFileSync(partial, mine, { mode: 0o600, flag: "wx" })
      linkSync(partial, turn)
    } catch (error) {
      if (!(error instanceof Error && "code" in error)) throw error
      if (error.code === "EEXIST") await this.clearAbandonedTurn(turn)
      return undefined
    } finally {
      rmSync(partial, { force: true })
    }
    const isMine = () => textOf(turn) === mine
    try {
      const info = this.info()
      if (!info || info.machine !== machine() || (info.owner && await ownerRuns(info.owner)) || !isMine()) return undefined
      const claimed = { ...info, owner }
      this.write(claimed)
      return claimed
    } finally {
      if (isMine()) rmSync(turn, { force: true })
    }
  }

  /**
   * Ends the turn of a process that was killed in the middle of it, for the next try. One that lives keeps it however
   * long it takes: a tab can stand still for many seconds.
   */
  private async clearAbandonedTurn(turn: string): Promise<void> {
    const seen = textOf(turn)
    if (seen === undefined) return
    const holder = read(turn, turnSchema)
    if (holder && await ownerRuns(holder)) return
    const taken = `${turn}.${randomUUID()}`
    try {
      renameSync(turn, taken)
      // Somebody else was faster and has a turn of its own by now.
      if (textOf(taken) !== seen) linkSync(taken, turn)
    } catch (error) {
      if (!(error instanceof Error && "code" in error)) throw error
    } finally {
      rmSync(taken, { force: true })
    }
  }

  private write(info: MonitorJobInfo): void {
    const file = join(this.dir, "job.json")
    const partial = `${file}.${randomUUID()}`
    writeFileSync(partial, JSON.stringify(info), { mode: 0o600, flag: "wx" })
    renameSync(partial, file)
  }
}

/** The monitors on record for a session, whoever reports them. */
export function monitorJobsOf(sessionID: string, root = monitorJobsRoot()): MonitorJob[] {
  let ids: string[]
  try {
    ids = readdirSync(root)
  } catch (error) {
    if (!(error instanceof Error && "code" in error)) throw error
    if (error.code !== "ENOENT") log("[monitor] Could not read the monitors on record", { root, error: error.message })
    return []
  }
  return ids.map((id) => new MonitorJob(id, root)).filter((job) => job.info()?.sessionID === sessionID)
}
