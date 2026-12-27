import { reportBestEffortCleanupError } from "./cleanup-errors.js"
import { LspClient } from "./client.js"
import { type ClientIdentity, lspClientKey } from "./client-key.js"
import { ClientStartups, type ManagedClient } from "./client-startup.js"
import {
  CLIENT_RESPAWN_COOLDOWN_MS,
  CLIENT_RESPAWN_RETRY_LIMIT,
  IDLE_TIMEOUT_MS,
  INIT_TIMEOUT_MS,
  MAX_RESIDENT_CLIENTS,
  OUT_OF_MEMORY_PAUSE_MS,
  REAPER_INTERVAL_MS,
  RECENTLY_USED_MS,
} from "./constants.js"
import { LspClientRespawnBudgetExceededError, LspStartRefusedError } from "./errors.js"
import { groupMemoryMb } from "./group-memory.js"
import {
  type MemoryCheck,
  memoryCheckFromEnvironment,
  type ShortageCheck,
  shortageCheckFromEnvironment,
} from "./memory-check.js"
import { reapingDone } from "./process.js"
import { installProcessSignalCleanup } from "./process-signal-cleanup.js"
import { StartAdmission, type StartGate } from "./start-admission.js"
import { realTimerProvider, repeatEvery, type TimerProvider } from "./timer-provider.js"
import type { ResolvedServer } from "./types.js"

interface RespawnBudget {
  deadGenerations: number
  exhaustedAt: number | null
}

export interface ClientSnapshot {
  root: string
  serverId: string
  refCount: number
  pendingWaiters: number
  lastUsedAt: number
  isInitializing: boolean
  alive: boolean
  command: string[]
}

export interface LspManagerOptions {
  idleTimeoutMs?: number
  initTimeoutMs?: number
  maxResidentClients?: number
  reaperIntervalMs?: number
  clientFactory?: (root: string, server: ResolvedServer) => LspClient
  now?: () => number
  /** Asked before a server starts; defaults to the command the environment names, if any. */
  memoryCheck?: MemoryCheck
  /** Asked about once a minute while there is an idle server; defaults to the same command. */
  shortageCheck?: ShortageCheck
  /** Schedules the reaper and limits how long a start waits for memory. */
  timers?: TimerProvider
  /** Gets one line per server that is ended for memory; defaults to stderr, the daemon's log. */
  log?: (line: string) => void
  /** Reads the memory of process groups, for that line. */
  memoryOf?: typeof groupMemoryMb
}

async function stopClientBestEffort(client: LspClient, killed = false): Promise<void> {
  try {
    await (killed ? client.goneAfterKill() : client.stop())
  } catch (error) {
    reportBestEffortCleanupError("client stop", error)
  }
}

/** Nobody uses it or waits for it, and it is not starting. */
function isUnused(managed: ManagedClient): boolean {
  return !managed.isInitializing && managed.refCount === 0 && managed.pendingWaiters === 0
}

export class LspManager {
  private readonly clients = new Map<string, ManagedClient>()
  /** In-flight stops per key; getClient awaits these instead of spawning a duplicate client. */
  private readonly pendingStops = new Map<string, Promise<void>>()
  private readonly respawnBudgets = new Map<string, RespawnBudget>()
  /** When the last server of a key ran out of memory. */
  private readonly outOfMemoryAt = new Map<string, number>()
  private readonly stopReaper: () => void
  private signalDisposer: (() => void) | null = null
  private disposed = false

  private readonly idleTimeoutMs: number
  private readonly initTimeoutMs: number
  private readonly memoryCheck: MemoryCheck | undefined
  private readonly shortageCheck: ShortageCheck | undefined
  private lookingAtMemory = false
  private readonly stopping = new AbortController()
  private readonly maxResidentClients: number
  private readonly clientFactory: (root: string, server: ResolvedServer) => LspClient
  private readonly now: () => number
  private readonly timers: TimerProvider
  private readonly log: (line: string) => void
  private readonly memoryOf: typeof groupMemoryMb
  private readonly gate: StartGate = { taken: undefined }
  private readonly startups: ClientStartups

  constructor(options: LspManagerOptions = {}) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS
    this.initTimeoutMs = options.initTimeoutMs ?? INIT_TIMEOUT_MS
    this.memoryCheck = options.memoryCheck ?? memoryCheckFromEnvironment()
    this.shortageCheck = options.shortageCheck ?? shortageCheckFromEnvironment()
    this.maxResidentClients = options.maxResidentClients ?? MAX_RESIDENT_CLIENTS
    this.clientFactory = options.clientFactory ?? ((root, server) => new LspClient(root, server))
    this.now = options.now ?? (() => Date.now())
    this.timers = options.timers ?? realTimerProvider
    this.log = options.log ?? ((line) => process.stderr.write(`[lsp] ${line}\n`))
    this.memoryOf = options.memoryOf ?? groupMemoryMb
    this.startups = new ClientStartups(this.now, (managed) => void this.discard(managed))

    const reaperIntervalMs = options.reaperIntervalMs ?? REAPER_INTERVAL_MS
    this.stopReaper = repeatEvery(this.timers, reaperIntervalMs, () => this.reapStale())
    this.signalDisposer = installProcessSignalCleanup(() => this.stopAll())
  }

  /**
   * Deletes-then-stops with a tombstone: the pending stop is recorded so a concurrent getClient
   * for the same key awaits it instead of spawning a duplicate client while the old one lingers
   * (production stops reach ~21s). The tombstone removes itself once the stop settles, which is
   * also when the server's last words are in.
   */
  private tombstoneStop(key: string, client: LspClient, killed: boolean): Promise<void> {
    const stop = stopClientBestEffort(client, killed).then(() => {
      if (client.ranOutOfMemory()) this.outOfMemoryAt.set(key, this.now())
    })
    this.pendingStops.set(key, stop)
    void stop.finally(() => {
      if (this.pendingStops.get(key) === stop) {
        this.pendingStops.delete(key)
      }
    })
    return stop
  }

  private recordDeadGeneration(key: string): void {
    let budget = this.respawnBudgets.get(key)
    if (budget === undefined) {
      budget = { deadGenerations: 0, exhaustedAt: null }
      this.respawnBudgets.set(key, budget)
    }
    budget.deadGenerations += 1
  }

  private markHealthyGeneration(key: string): void {
    this.respawnBudgets.delete(key)
  }

  private ensureNotOutOfMemory(key: string, root: string, serverId: string): void {
    const at = this.outOfMemoryAt.get(key)
    if (at === undefined) return
    const remainingMs = at + OUT_OF_MEMORY_PAUSE_MS - this.now()
    if (remainingMs > 0) {
      throw new LspStartRefusedError(
        `LSP server ${serverId} ran out of memory on ${root}, so it is not started again for that project yet. ` +
          `It can start again in ${Math.ceil(remainingMs / 60_000)} min.`,
      )
    }
    this.outOfMemoryAt.delete(key)
  }

  /** Throws while the respawn budget is spent and the cooldown has not elapsed. */
  private ensureRespawnAllowed(key: string, root: string, serverId: string): void {
    const budget = this.respawnBudgets.get(key)
    if (budget === undefined || budget.deadGenerations < CLIENT_RESPAWN_RETRY_LIMIT) return
    if (budget.exhaustedAt === null) {
      budget.exhaustedAt = this.now()
      throw new LspClientRespawnBudgetExceededError(serverId, root, CLIENT_RESPAWN_RETRY_LIMIT)
    }
    if (this.now() - budget.exhaustedAt < CLIENT_RESPAWN_COOLDOWN_MS) {
      throw new LspClientRespawnBudgetExceededError(serverId, root, CLIENT_RESPAWN_RETRY_LIMIT)
    }
    budget.deadGenerations = 0
    budget.exhaustedAt = null
  }

  private startupExpired(managed: ManagedClient, t: number): boolean {
    return (
      managed.isInitializing && managed.initializingSince !== null && t - managed.initializingSince > this.initTimeoutMs
    )
  }

  private reapStale(): void {
    const t = this.now()
    for (const managed of [...this.clients.values()]) {
      const idle = isUnused(managed) && t - managed.lastUsedAt > this.idleTimeoutMs
      if (idle || this.startupExpired(managed, t)) this.discard(managed)
    }
    if (this.memoryCheck !== undefined || this.shortageCheck !== undefined) void this.lookAtMemory()
  }

  /**
   * One look at a time at what the servers take and at whether the machine is short of memory. The sizes are
   * read here and not when a server is ended: that must not wait, and afterwards there is nothing left to read.
   */
  private async lookAtMemory(): Promise<void> {
    if (this.lookingAtMemory) return
    this.lookingAtMemory = true
    try {
      const servers = [...this.clients.values()].map((managed) => ({ managed, pid: managed.client.pid() }))
      const memoryMb = await this.memoryOf(servers.flatMap(({ pid }) => pid ?? []))
      for (const { managed, pid } of servers) managed.memoryMb = pid === undefined ? undefined : memoryMb.get(pid)
      const endable = () => [...this.clients.values()].filter((managed) => this.mayEndAtOnce(managed))
      if (endable().length === 0) return
      const shortage = await this.shortageCheck?.(this.stopping.signal)
      if (shortage === undefined) return
      // One per round, the largest first, so that a short peak does not cost every server.
      const largest = endable().reduce<ManagedClient | undefined>(
        (found, managed) => (found !== undefined && (found.memoryMb ?? 0) >= (managed.memoryMb ?? 0) ? found : managed),
        undefined,
      )
      if (largest !== undefined) void this.endAtOnce(largest, `because memory is short: ${shortage}`, () => true)
    } finally {
      this.lookingAtMemory = false
    }
  }

  /** Ends the idle servers of other workspace roots, so that `server` can have their memory, and returns their ends. */
  private endIdleServersFor(root: string, server: ResolvedServer, isInTime: () => boolean): Promise<void>[] {
    return [...this.clients.values()]
      .filter((managed) => managed.root !== root && this.mayEndAtOnce(managed))
      .map((managed) => this.endAtOnce(managed, `to make room for ${server.id} of ${root}`, isInTime))
  }

  /**
   * Whether `managed` may be ended for memory: nobody has used it lately, and it leaves nothing half-written. It
   * is a client of this manager, so it is nothing that another daemon or person started.
   */
  private mayEndAtOnce(managed: ManagedClient): boolean {
    return (
      this.clients.get(managed.key) === managed &&
      isUnused(managed) &&
      this.now() - managed.lastUsedAt >= RECENTLY_USED_MS &&
      managed.leavesNothingHalfWritten &&
      managed.client.canKillGroup()
    )
  }

  /** It stays in the pool, and usable, unless the signal goes out. */
  private async endAtOnce(managed: ManagedClient, why: string, isInTime: () => boolean): Promise<void> {
    const { client, serverId, root, memoryMb } = managed
    const size = memoryMb === undefined ? "memory unknown" : `${memoryMb} MB when last looked at`
    const what = `the idle server ${serverId} of ${root} (pid ${client.pid()}, ${size}) ${why}`
    await reapingDone()
    // No await from here to the discard, so nobody can be given a server that is about to end.
    if (!isInTime()) return this.log(`kept ${what}: there is no time left`)
    if (!this.mayEndAtOnce(managed) || !client.killGroup()) return this.log(`kept ${what}: it is in use again or gone`)
    this.log(`sent SIGKILL to ${what}`)
    await this.discard(managed, true)
  }

  /**
   * Frees capacity for one new client by stopping the least recently used idle client.
   *
   * Only clients with no in-flight work are eligible, so a resident server is never torn down
   * underneath a live request; when every resident client is busy the cap is exceeded instead.
   */
  private evictForAdmission(): void {
    while (this.clients.size >= this.maxResidentClients) {
      const victim = this.leastRecentlyUsedIdleClient()
      if (!victim) return
      this.discard(victim)
    }
  }

  private leastRecentlyUsedIdleClient(): ManagedClient | null {
    let candidate: ManagedClient | null = null
    for (const managed of this.clients.values()) {
      if (!isUnused(managed)) continue
      if (candidate === null || managed.lastUsedAt < candidate.lastUsedAt) candidate = managed
    }
    return candidate
  }

  /** Drops `managed` from the pool and stops it as a tracked tombstone, once; nothing here awaits the stop. */
  private discard(managed: ManagedClient, killed = false): Promise<void> | undefined {
    if (this.clients.get(managed.key) !== managed) return undefined
    this.clients.delete(managed.key)
    return this.tombstoneStop(managed.key, managed.client, killed)
  }

  async getClient(root: string, server: ResolvedServer, signal?: AbortSignal): Promise<LspClient> {
    const { memoryCheck, timers, gate } = this
    const endIdleServers = (isInTime: () => boolean) => this.endIdleServersFor(root, server, isInTime)
    const { command } = server
    const admission = new StartAdmission({ root, command, signal, memoryCheck, timers, gate, endIdleServers })
    try {
      return await this.acquire(root, server, admission, signal)
    } finally {
      admission.end()
    }
  }

  /** Every await here happens before the acquisition counts or while it counts as a waiter (client-startup.ts). */
  private async acquire(
    root: string,
    server: ResolvedServer,
    admission: StartAdmission,
    signal: AbortSignal | undefined,
  ): Promise<LspClient> {
    const key = lspClientKey(root, server)
    for (;;) {
      if (this.disposed) {
        throw new Error("LspManager has been disposed")
      }
      signal?.throwIfAborted()
      const pendingStop = this.pendingStops.get(key)
      if (pendingStop !== undefined) {
        await admission.stopped(pendingStop)
        continue
      }
      let managed = this.clients.get(key)
      if (managed !== undefined && this.startupExpired(managed, this.now())) {
        this.discard(managed)
        continue
      }
      if (managed === undefined) {
        this.ensureNotOutOfMemory(key, root, server.id)
        if (!admission.mayStart()) {
          await admission.step()
          // The pool may have changed meanwhile, so it is looked at again before anything starts or is refused.
          continue
        }
        this.evictForAdmission()
        this.ensureRespawnAllowed(key, root, server.id)
        managed = this.startClient(key, root, server)
      }
      admission.leave()

      const { initPromise } = managed
      if (initPromise !== null) {
        await this.startups.wait(managed, initPromise, signal)
        if (signal?.aborted) {
          this.startups.detach(managed)
          signal.throwIfAborted()
        }
        managed.pendingWaiters--
      }
      // No await from the waiter's uncounting above to the reference below.
      if (this.clients.get(key) !== managed) continue
      if (!managed.client.isAlive()) {
        this.recordDeadGeneration(key)
        this.discard(managed)
        continue
      }
      this.markHealthyGeneration(key)
      managed.refCount++
      managed.lastUsedAt = this.now()
      return managed.client
    }
  }

  private startClient(key: string, root: string, server: ResolvedServer): ManagedClient {
    const client = this.clientFactory(root, server)
    const managed = this.startups.begin({
      key,
      root,
      serverId: server.id,
      leavesNothingHalfWritten: server.leavesNothingHalfWritten === true,
      client,
    })
    this.clients.set(key, managed)
    return managed
  }

  /** Gives back the reference on `client`; a client no longer pooled for the key has none left to give back. */
  releaseClient(root: string, server: ClientIdentity, client?: LspClient): void {
    const managed = this.clients.get(lspClientKey(root, server))
    if (client !== undefined && managed?.client !== client) return
    if (managed && managed.refCount > 0) {
      managed.refCount--
      managed.lastUsedAt = this.now()
    }
  }

  invalidateClient(root: string, server: ClientIdentity, client?: LspClient): void {
    const managed = this.clients.get(lspClientKey(root, server))
    if (!managed) return
    if (client && managed.client !== client) return
    this.discard(managed)
  }

  isServerInitializing(root: string, server: ClientIdentity): boolean {
    const managed = this.clients.get(lspClientKey(root, server))
    return managed?.isInitializing ?? false
  }

  getSnapshot(): ClientSnapshot[] {
    const snapshots: ClientSnapshot[] = []
    for (const managed of this.clients.values()) {
      snapshots.push({
        root: managed.root,
        serverId: managed.serverId,
        refCount: managed.refCount,
        pendingWaiters: managed.pendingWaiters,
        lastUsedAt: managed.lastUsedAt,
        isInitializing: managed.isInitializing,
        alive: managed.client.isAlive(),
        command: managed.client.command(),
      })
    }
    return snapshots
  }

  hasClient(root: string, server: ClientIdentity): boolean {
    return this.clients.has(lspClientKey(root, server))
  }

  clientCount(): number {
    return this.clients.size
  }

  async stopAll(): Promise<void> {
    this.disposed = true
    this.stopping.abort()

    this.stopReaper()

    if (this.signalDisposer) {
      this.signalDisposer()
      this.signalDisposer = null
    }

    const stopPromises: Promise<void>[] = []
    for (const managed of this.clients.values()) {
      stopPromises.push(stopClientBestEffort(managed.client))
    }
    const tombstonedStops = [...this.pendingStops.values()]
    this.clients.clear()
    this.respawnBudgets.clear()
    this.outOfMemoryAt.clear()
    await Promise.allSettled([...stopPromises, ...tombstonedStops])
    this.pendingStops.clear()
  }
}

let _defaultInstance: LspManager | null = null

export function getLspManager(): LspManager {
  if (!_defaultInstance) {
    _defaultInstance = new LspManager()
  }
  return _defaultInstance
}

export async function disposeDefaultLspManager(): Promise<void> {
  if (_defaultInstance) {
    const m = _defaultInstance
    _defaultInstance = null
    await m.stopAll()
  }
}
