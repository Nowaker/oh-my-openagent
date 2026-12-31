import { randomUUID } from "node:crypto"
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { hostname } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { log } from "../../shared"
import type { OwnerProcess } from "../background-agent/task-recovery-store"
import { getDataDir } from "../../shared/data-path"
import { currentVibetermOwner, ownerRuns } from "./monitor-job-owner"
import type { OutputLine } from "./types"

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
 *   let-go.json  Vibeterm's: it put the idle tab away and ended the monitor for that, so nothing waits for its end.
 *   notice.json  Vibeterm's: the session was told of the end when it moved.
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
/** Vibeterm's: a session move told the end, with the session's new home or on the way there. */
const noticeSchema = z.object({ version: z.literal(PROTOCOL), outcome: z.string() })
const resultSchema = z.object({ version: z.literal(PROTOCOL), kind: z.enum(["exit", "lost"]), stopReason: z.literal("timeout").optional(),
  exitCode: z.number().int().optional(), signal: z.number().int().optional() })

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

/** Undefined when there is none. One that is there and cannot be read throws. */
function readOrThrow<S extends z.ZodType>(path: string, schema: S): z.output<S> | undefined {
  try {
    const parsed = schema.safeParse(JSON.parse(readFileSync(path, "utf8")))
    return parsed.success ? parsed.data : undefined
  } catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && "code" in error && error.code === "ENOENT")) return undefined
    throw error
  }
}

function read<S extends z.ZodType>(path: string, schema: S): z.output<S> | undefined {
  try {
    return readOrThrow(path, schema)
  } catch (error) {
    if (error instanceof Error && "code" in error) return undefined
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

/**
 * On record, a stop nobody has to hear of: no later process takes the monitor up, and Vibeterm's collector ends what still
 * runs of it and clears the record away. A monitor whose end was told becomes one, whatever ended it.
 */
const FINISHED = { state: "stopping", stopReason: "cancelled", stoppedByPerson: undefined } as const

/** Without a record nothing here does anything, and the monitor ends with this process. */
export class MonitorJob {
  readonly dir: string
  /** The session knows that it ended. */
  told = false
  /** This process, once it reports the events. */
  private owner: OwnerProcess | undefined
  /** The record as this process last read or wrote it. */
  private known: MonitorJobInfo | undefined
  /** The last line the session has. */
  private lastTold: OutputLine | undefined

  /** `kept`: whether there is a record. Without one no file is looked for: a stop has to work when none can be opened. */
  constructor(
    readonly id: string,
    root = monitorJobsRoot(),
    private kept = false,
  ) {
    this.dir = join(root, id)
  }

  info(): MonitorJobInfo | undefined {
    const info = this.kept ? read(join(this.dir, "job.json"), jobSchema) : undefined
    this.known = info ?? this.known
    return info
  }

  /** How to follow the command, once it can go on without this process. */
  attach(): readonly string[] | undefined {
    return this.kept ? read(join(this.dir, "handle.json"), handleSchema)?.attach : undefined
  }

  remarks(): readonly { readonly from: number; readonly to: number }[] {
    return (this.kept ? read(join(this.dir, "remarks.json"), remarksSchema)?.places : undefined) ?? []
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
    try {
      return !this.canOutliveUs() || readOrThrow(join(this.dir, "result.json"), resultSchema) !== undefined
    } catch (error) {
      if (error instanceof Error && "code" in error) return false
      throw error
    }
  }

  /** Whether the command runs on although what followed it is gone, as far as anything says. */
  goesOn(): boolean {
    return this.survives() && !this.ended()
  }

  private canOutliveUs(): boolean {
    return this.kept && readOrThrow(join(this.dir, "handle.json"), handleSchema) !== undefined
  }

  /** Whether some process still has to take it up: its command goes on, or its session has not heard of the end. */
  waits(): boolean {
    const info = this.info()
    return info !== undefined && info.machine === machine() && !this.isFinished(info) && this.attach() !== undefined
  }

  /** Whether the record is gone, or leaves nothing for any process to do. Not when it only cannot be read. */
  isSettled(): boolean {
    if (!this.kept) return true
    try {
      const info = readOrThrow(join(this.dir, "job.json"), jobSchema)
      return info === undefined || this.isFinished(info)
    } catch (error) {
      if (error instanceof Error && "code" in error) return false
      throw error
    }
  }

  wasLetGo(): boolean {
    return this.kept && existsSync(join(this.dir, "let-go.json"))
  }

  /** The exit code on record, as whoever follows the command would end with. */
  exitCode(): number | undefined {
    const result = read(join(this.dir, "result.json"), resultSchema)
    return result?.exitCode ?? (result?.signal === undefined ? undefined : 128 + result.signal)
  }

  /** Whether its session has nothing to hear of it any more. */
  isFinished(info: MonitorJobInfo): boolean {
    if (info.state === "stopping" && info.stopReason === "cancelled" && !info.stoppedByPerson) return true
    return read(join(this.dir, "notice.json"), noticeSchema) !== undefined && this.ended()
  }

  /** False when it cannot be kept, on a full disk for one: the monitor then ends with this process. */
  create(info: Omit<MonitorJobInfo, "version" | "state" | "stopReason" | "stoppedByPerson" | "wake" | "lines" | "eventsDelivered" | "machine">): boolean {
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 })
      this.write({ ...info, version: PROTOCOL, state: "background", lines: { sequence: 0, bytes: 0 }, eventsDelivered: 0, machine: machine() })
      this.kept = true
      this.owner = info.owner ?? undefined
      return true
    } catch (error) {
      this.logFailure(error)
      this.forget()
      return false
    }
  }

  queued(sequence: number): void {
    this.note(({ lines }) => ({ lines: { ...lines, sequence } }))
  }

  /** The session has these lines of batch `sequence`, the last one of the watch at its `end`. */
  delivered(events: readonly OutputLine[], sequence: number, end: boolean): void {
    this.told ||= end
    this.lastTold = events.at(-1) ?? this.lastTold
    const bytes = events.findLast((line) => line.end !== undefined)?.end
    // One that cannot be read any more is written anew: a later process that can would tell the end again otherwise.
    const unread = end && this.info() === undefined && !this.isSettled() ? this.known : undefined
    this.note(({ lines, eventsDelivered }) => ({
      lines: { sequence: Math.max(lines.sequence, sequence), bytes: bytes ?? lines.bytes },
      eventsDelivered: eventsDelivered + events.length,
      ...(end ? FINISHED : {}),
    }), unread)
  }

  /** Writes down again that the session knows the end; false when that still cannot be. Another process that has the monitor by now does it itself. */
  finish(): boolean {
    if (this.isSettled()) return true
    const info = this.info() ?? this.known
    if (!info || (info.owner !== null && !this.owns(info))) return true
    // Nobody's from then on: the collector leaves alone what a living process follows.
    this.note(() => ({ ...FINISHED, owner: null }), info)
    return this.isSettled()
  }

  private owns({ owner }: MonitorJobInfo): boolean {
    return owner?.pid === this.owner?.pid && owner?.start === this.owner?.start
  }

  /** A line that was cut, and passed on before it was over, ends here. */
  reached(line: OutputLine): void {
    const { end } = line
    if (line === this.lastTold && end !== undefined) this.note(({ lines }) => ({ lines: { ...lines, bytes: end } }))
  }

  /** Lets go of it: another process may take it up, or the collector finish it. Not when another one has it by now. */
  release(): void {
    this.note((info) => this.owns(info) ? { owner: null, ...(this.told ? FINISHED : {}) } : undefined)
  }

  switched(wake: NonNullable<MonitorJobInfo["wake"]>): void {
    this.note(() => ({ wake }))
  }

  /** Writes what a later process goes by. Without it that one repeats something, which is no reason to end this watch. */
  private note(change: (info: MonitorJobInfo) => Partial<MonitorJobInfo> | undefined, info = this.info()): void {
    const changed = info && change(info)
    if (!changed) return
    try {
      this.write({ ...info, ...changed })
    } catch (error) {
      this.logFailure(error)
    }
  }

  private logFailure(error: unknown): void {
    if (!(error instanceof Error && "code" in error)) throw error
    log("[monitor] The record of a monitor could not be changed", { monitorId: this.id, error: error.message })
  }

  /** Throws when the command could go on without us and this cannot be written: told to end now, its shell would leave it running. */
  stopping(stopReason: NonNullable<MonitorJobInfo["stopReason"]>, byPerson = false): void {
    if (!this.kept) return
    try {
      const info = this.toStop()
      if (info?.state === "background") this.write({ ...info, state: "stopping", stopReason, ...(byPerson ? { stoppedByPerson: true } : {}) })
    } catch (error) {
      if (this.canOutliveUs()) throw error
      this.logFailure(error)
    }
  }

  /** One that cannot be read is stopped as this process knows it. */
  private toStop(): MonitorJobInfo | undefined {
    try {
      return readOrThrow(join(this.dir, "job.json"), jobSchema)
    } catch (error) {
      if (this.known && error instanceof Error && "code" in error) return this.known
      throw error
    }
  }

  /**
   * Forgets a command that ended. One whose shell was cut off before it wrote down the end stays on record, for
   * Vibeterm's collector to finish the stop: it leaves alone what a living process follows.
   */
  settle(): void {
    if (this.ended()) this.forget()
    else this.release()
  }

  private forget(): void {
    try {
      rmSync(this.dir, { recursive: true, force: true })
    } catch (error) {
      this.logFailure(error)
    }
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
      const seen = this.info()
      if (!seen || seen.machine !== machine() || (seen.owner && await ownerRuns(seen.owner)) || !isMine()) return undefined
      // Its last owner may have written once more before it was gone.
      const info = this.info()
      if (!info) return undefined
      const claimed = { ...info, owner }
      this.write(claimed)
      this.owner = owner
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
    this.known = info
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
  return ids.map((id) => new MonitorJob(id, root, true)).filter((job) => job.info()?.sessionID === sessionID)
}
