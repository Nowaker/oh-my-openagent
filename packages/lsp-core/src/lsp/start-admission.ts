import { awaitWithSignal } from "./client-startup.js"
import { START_DECISION_MS } from "./constants.js"
import { LspStartRefusedError } from "./errors.js"
import type { MemoryCheck } from "./memory-check.js"
import type { TimerProvider } from "./timer-provider.js"

/** Held by one call at a time, from its question to the memory check until its server is starting. */
export interface StartGate {
  taken: Promise<void> | undefined
}

export interface StartRequest {
  readonly root: string
  readonly command: readonly string[]
  readonly signal: AbortSignal | undefined
  readonly memoryCheck: MemoryCheck | undefined
  readonly timers: TimerProvider
  readonly gate: StartGate
  /** Ends other projects' idle servers while there is time and returns their ends; none when there is nothing to end. */
  readonly endIdleServers: (isInTime: () => boolean) => readonly Promise<void>[]
}

interface Limit {
  readonly passed: Promise<void>
  readonly signal: AbortSignal
  readonly end: () => void
}

/**
 * The way of one call through the memory check, when there is one. `step()` waits for one thing at most, and
 * the caller looks at its pool again after each: another call may have started the same server meanwhile.
 *
 * All starts go through one gate, so what is free for one of them is not counted by a second one before the
 * first has started. A refused start ends idle servers once and asks once more. Nothing is ended or started
 * later than START_DECISION_MS after the call began: its caller would give up on a server that new.
 */
export class StartAdmission {
  private readonly deadline: number
  private allowed: boolean
  private refused = false
  private reason: string | undefined
  private madeRoom = false
  private limit: Limit | undefined
  private openGate: (() => void) | undefined

  constructor(private readonly request: StartRequest) {
    this.deadline = request.timers.now() + START_DECISION_MS
    this.allowed = request.memoryCheck === undefined
  }

  /** Throws when it is too late. The caller starts its server, or takes the next step, without waiting in between. */
  mayStart(): boolean {
    if (this.request.memoryCheck !== undefined && !this.isInTime()) {
      throw new LspStartRefusedError(this.reason ?? "the server could not be started in time.")
    }
    return this.allowed
  }

  async step(): Promise<void> {
    const { gate, endIdleServers } = this.request
    if (this.openGate === undefined) {
      if (gate.taken !== undefined) return this.within(gate.taken)
      gate.taken = new Promise((resolve) => {
        this.openGate = () => {
          gate.taken = undefined
          resolve()
        }
      })
    }
    if (!this.refused) return this.ask()
    const ends = this.madeRoom ? [] : endIdleServers(() => this.isInTime())
    if (ends.length === 0) throw new LspStartRefusedError(this.reason ?? "there is too little memory for it.")
    this.madeRoom = true
    this.refused = false
    await this.within(Promise.all(ends))
  }

  /** Waits for the stop of a server that this call wants to start again; not longer than there is time to start it. */
  async stopped(stop: Promise<void>): Promise<void> {
    if (this.request.memoryCheck === undefined) return awaitWithSignal(stop, this.request.signal)
    await this.within(stop)
    this.mayStart()
  }

  /** The call has a server, a new one or another call's. Should it need a further one, that is asked about again. */
  leave(): void {
    this.openGate?.()
    this.openGate = undefined
    this.allowed = this.request.memoryCheck === undefined
    this.refused = false
    this.madeRoom = false
  }

  /** Ends whatever still runs or waits for this call. */
  end(): void {
    this.leave()
    this.limit?.end()
  }

  private isInTime(): boolean {
    return !this.limit?.signal.aborted && this.request.timers.now() < this.deadline
  }

  private async ask(): Promise<void> {
    const { memoryCheck, root, command } = this.request
    this.limit ??= this.startLimit()
    const answer = memoryCheck?.(root, command, this.limit.signal).then((reason) => {
      this.allowed = reason === undefined
      this.refused = reason !== undefined
      this.reason = reason ?? this.reason
    })
    await this.within(answer ?? Promise.resolve())
  }

  /** Waits for `work` as long as there is time left for the call. */
  private async within(work: Promise<unknown>): Promise<void> {
    this.limit ??= this.startLimit()
    await awaitWithSignal(Promise.race([work, this.limit.passed]), this.request.signal)
  }

  private startLimit(): Limit {
    const { timers } = this.request
    const controller = new AbortController()
    let end = () => {}
    const passed = new Promise<void>((resolve) => {
      end = () => {
        timers.clearTimeout(timer)
        controller.abort()
        resolve()
      }
      const timer = timers.setTimeout(end, Math.max(0, this.deadline - timers.now()))
    })
    return { passed, signal: controller.signal, end }
  }
}
