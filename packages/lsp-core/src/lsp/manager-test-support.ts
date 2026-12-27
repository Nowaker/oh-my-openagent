import { LspClient } from "./client.js"
import { ControlledClock } from "./controlled-clock-test-support.js"
import { LspManager } from "./manager.js"
import type { groupMemoryMb } from "./group-memory.js"
import type { MemoryCheck, ShortageCheck } from "./memory-check.js"
import type { TimerProvider } from "./timer-provider.js"
import type { ResolvedServer } from "./types.js"

export const SERVER: ResolvedServer = {
  id: "typescript",
  command: ["fake-ts-ls"],
  extensions: [".ts"],
  priority: 1,
  leavesNothingHalfWritten: true,
}
export const IDLE_TIMEOUT_MS = 1_000
export const INIT_TIMEOUT_MS = 5_000
export const REAPER_INTERVAL_MS = 100

export interface Gate {
  readonly promise: Promise<void>
  open(): void
}

function gate(): Gate {
  let resolvePromise: (() => void) | undefined
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve
  })
  return { promise, open: () => resolvePromise?.() }
}

/** A client whose start finishes when `started` opens and whose stop finishes when `stopped` opens. */
class GatedClient extends LspClient {
  readonly started = gate()
  readonly stopped = gate()
  /** Opens when the manager ends the client to make room for another one. */
  readonly ending = gate()
  stopCount = 0
  endAtOnceCount = 0
  private alive = true
  private diedOfMemory = false

  constructor(
    root: string,
    holdStart: boolean,
    holdStop: boolean,
    server: ResolvedServer,
    private readonly fakePid: number,
  ) {
    super(root, server)
    if (!holdStart) this.started.open()
    if (!holdStop) this.stopped.open()
  }

  override async start(): Promise<void> {
    await this.started.promise
  }

  override async initialize(): Promise<void> {}

  override async stop(): Promise<void> {
    this.stopCount += 1
    await this.stopped.promise
    this.alive = false
  }

  override pid(): number {
    return this.fakePid
  }

  override canKillGroup(): boolean {
    return this.alive
  }

  override killGroup(): boolean {
    this.endAtOnceCount += 1
    this.ending.open()
    return true
  }

  override async goneAfterKill(): Promise<void> {
    await this.stop()
  }

  override isAlive(): boolean {
    return this.alive
  }

  override ranOutOfMemory(): boolean {
    return this.diedOfMemory
  }

  die(cause: "crash" | "out of memory"): void {
    this.alive = false
    this.diedOfMemory = cause === "out of memory"
  }

  running(): boolean {
    return this.alive && this.stopCount === 0
  }
}

export interface GatedManagerOptions {
  readonly maxResidentClients?: number
  readonly idleTimeoutMs?: number
  /** Whether the start of the n-th spawned client (0-based) waits for its gate. */
  readonly holdStart?: (index: number) => boolean
  readonly holdStops?: boolean
  readonly memoryCheck?: MemoryCheck
  readonly shortageCheck?: ShortageCheck
  readonly log?: (line: string) => void
  readonly memoryOf?: typeof groupMemoryMb
  /** Replaces the clock's setTimeout, for timers that do not fire in time. */
  readonly setTimeout?: TimerProvider["setTimeout"]
}

/** A real LspManager over gated fake clients, on a virtual clock that also drives its reaper. */
export function gatedManager(options: GatedManagerOptions = {}) {
  const clock = new ControlledClock()
  const clients: GatedClient[] = []
  const manager = new LspManager({
    maxResidentClients: options.maxResidentClients ?? 6,
    idleTimeoutMs: options.idleTimeoutMs ?? IDLE_TIMEOUT_MS,
    initTimeoutMs: INIT_TIMEOUT_MS,
    reaperIntervalMs: REAPER_INTERVAL_MS,
    now: clock.now,
    timers: { ...clock, setTimeout: options.setTimeout ?? clock.setTimeout },
    ...(options.memoryCheck === undefined ? {} : { memoryCheck: options.memoryCheck }),
    ...(options.shortageCheck === undefined ? {} : { shortageCheck: options.shortageCheck }),
    ...(options.log === undefined ? {} : { log: options.log }),
    memoryOf: options.memoryOf ?? (async () => new Map()),
    clientFactory: (root, server) => {
      const holdStart = options.holdStart?.(clients.length) ?? false
      const client = new GatedClient(root, holdStart, options.holdStops ?? false, server, clients.length + 1)
      clients.push(client)
      return client
    },
  })
  return { manager, clients, clock }
}

/** Per pooled key: root, references, counted waiters, still starting. */
export function pool(manager: LspManager) {
  return manager
    .getSnapshot()
    .map((entry) => [entry.root, entry.refCount, entry.pendingWaiters, entry.isInitializing] as const)
}

/**
 * Runs `action` after `turns` microtask turns. Sweeping `turns` lands the action at every step of a
 * promise chain (here: a start finishing and its waiters resuming) without timers or sleeps.
 */
export async function afterMicrotasks(turns: number, action: () => void): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve()
  action()
}

export const MICROTASK_SWEEP = Array.from({ length: 12 }, (_, turns) => turns)

export function settle<T>(promise: Promise<T>): Promise<{ readonly value?: T; readonly error?: unknown }> {
  return promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  )
}
