import { afterEach, expect, jest, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { awaitWithinTestBudget } from "../../../../../test-support/test-deadline"
import { RunningJobsLedger } from "./ledger"
import { createRunningJobsLedger, STARTUP_CLAIM_DELAY_MS } from "./wiring"

const sessionID = "ses_parent"
const roots: string[] = []

afterEach(() => {
  jest.useRealTimers()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function lostRecord() {
  const root = mkdtempSync(join(tmpdir(), "omo-running-jobs-admission-"))
  roots.push(root)
  const previous = new RunningJobsLedger({
    root,
    pid: 100,
    sources: [() => [{
      kind: "monitor",
      id: "mon_old",
      sessionId: sessionID,
      description: "old watcher",
      startedAt: "1970-01-01T00:00:00.000Z",
    }]],
    onLost: () => {},
  })
  previous.flush()
  return { root, file: previous.path(sessionID) }
}

function owner() {
  let sealed = false
  let active = 0
  const idle = Promise.withResolvers<void>()
  return {
    busy: () => active !== 0,
    idle: idle.promise,
    seal: () => { sealed = true },
    unseal: () => { sealed = false },
    reserve: (): Disposable => {
      if (sealed) throw new Error("The owner is sealed")
      active += 1
      return { [Symbol.dispose]: () => {
        active -= 1
        if (active === 0) idle.resolve()
      } }
    },
  }
}

test.each(["recovery", "notice handoff"] as const)("holds startup through recovery and notice handoff when %s settles first", async (settlesFirst) => {
  const { root, file } = lostRecord()
  const gate = owner()
  const entered = Promise.withResolvers<void>()
  const recovery = Promise.withResolvers<void>()
  const handoff = Promise.withResolvers<void>()
  const notices: string[] = []
  jest.useFakeTimers()
  const subject = createRunningJobsLedger({
    root,
    pid: 200,
    isAlive: () => false,
    argv: ["opencode", "-s", sessionID],
    reserveOwnerWork: gate.reserve,
    backgroundManager: {
      listUnfinishedTasks: () => [],
      queueSessionNotice: (session) => {
        notices.push(session)
        return handoff.promise
      },
      recoverInterruptedTaskRuns: () => {
        entered.resolve()
        return recovery.promise
      },
    },
    bashBackgroundManager: { listAll: () => [] },
  })

  try {
    expect(gate.busy()).toBe(true)
    expect(existsSync(file)).toBe(true)
    jest.advanceTimersByTime(STARTUP_CLAIM_DELAY_MS)
    jest.useRealTimers()
    await awaitWithinTestBudget(entered.promise, "startup durable recovery")
    expect(notices).toEqual([sessionID])
    expect(gate.busy()).toBe(true)

    const joinedRecovery = subject.claimSession(sessionID)
    if (settlesFirst === "recovery") {
      recovery.resolve()
      await joinedRecovery
    } else {
      handoff.resolve()
      await handoff.promise
    }
    subject.shutdown()
    expect(gate.busy()).toBe(true)

    recovery.resolve()
    handoff.resolve()
    await awaitWithinTestBudget(gate.idle, "startup reservation release")
    expect(gate.busy()).toBe(false)
  } finally {
    recovery.resolve()
    handoff.resolve()
    subject.shutdown()
  }
})

test.each(["startup", "claim", "flush"] as const)("leaves the previous record untouched when %s admission is refused", async (entry) => {
  const { root, file } = lostRecord()
  const original = readFileSync(file, "utf8")
  const gate = owner()
  gate.seal()
  let recoveries = 0
  const notices: string[] = []
  jest.useFakeTimers()
  const subject = createRunningJobsLedger({
    root,
    pid: 200,
    isAlive: () => false,
    argv: entry === "startup" ? ["opencode", "-s", sessionID] : [],
    reserveOwnerWork: gate.reserve,
    backgroundManager: {
      listUnfinishedTasks: () => [],
      queueSessionNotice: async (session) => { notices.push(session) },
      recoverInterruptedTaskRuns: async () => { recoveries += 1 },
    },
    bashBackgroundManager: { listAll: () => [
      { id: "bash_new", sessionID, command: "true", outputPath: "output", startedAt: 0, timeoutMs: null },
    ] },
  })

  try {
    switch (entry) {
      case "startup": break
      case "claim": await subject.claimSession(sessionID); break
      case "flush": subject.flush(); break
    }
    gate.unseal()
    jest.advanceTimersByTime(2 * STARTUP_CLAIM_DELAY_MS)
    expect(readFileSync(file, "utf8")).toBe(original)
    expect(notices).toEqual([])
    expect(recoveries).toBe(0)

    await subject.claimSession(sessionID)
    expect(notices).toEqual([sessionID])
    expect(recoveries).toBe(1)
  } finally {
    subject.shutdown()
  }
})

test("releases the queued startup reservation on shutdown even after an early message claims the session", async () => {
  const { root, file } = lostRecord()
  const gate = owner()
  const notices: string[] = []
  jest.useFakeTimers()
  const subject = createRunningJobsLedger({
    root,
    pid: 200,
    isAlive: () => false,
    argv: ["opencode", "-s", sessionID],
    reserveOwnerWork: gate.reserve,
    backgroundManager: {
      listUnfinishedTasks: () => [],
      queueSessionNotice: async (session) => { notices.push(session) },
    },
    bashBackgroundManager: { listAll: () => [] },
  })
  try {
    await subject.claimSession(sessionID)
    expect(existsSync(file)).toBe(false)
    expect(gate.busy()).toBe(true)
    subject.shutdown()
    subject.shutdown()
    jest.advanceTimersByTime(STARTUP_CLAIM_DELAY_MS)
    jest.useRealTimers()

    await awaitWithinTestBudget(gate.idle, "queued startup cancellation")
    expect(notices).toEqual([sessionID])
    expect(gate.busy()).toBe(false)
  } finally {
    subject.shutdown()
  }
})

test("joins durable recovery without deadlocking when notice handoff reenters claimSession", async () => {
  const { root } = lostRecord()
  const gate = owner()
  const recovery = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const admitted: boolean[] = []
  const subject = createRunningJobsLedger({
    root,
    pid: 200,
    isAlive: () => false,
    argv: [],
    reserveOwnerWork: gate.reserve,
    backgroundManager: {
      listUnfinishedTasks: () => [],
      queueSessionNotice: async (session): Promise<void> => {
        admitted.push(gate.busy())
        await subject.claimSession(session)
      },
      recoverInterruptedTaskRuns: () => {
        admitted.push(gate.busy())
        entered.resolve()
        return recovery.promise
      },
    },
    bashBackgroundManager: { listAll: () => [] },
  })

  try {
    const first = subject.claimSession(sessionID)
    const duplicate = subject.claimSession(sessionID)
    await awaitWithinTestBudget(entered.promise, "reentrant durable recovery")
    recovery.resolve()
    await awaitWithinTestBudget(Promise.all([first, duplicate]), "joined claim and notice handoff")
    expect(admitted).toEqual([true, true])
    await awaitWithinTestBudget(gate.idle, "reentrant claim reservation release")
    expect(gate.busy()).toBe(false)
  } finally {
    recovery.resolve()
    subject.shutdown()
  }
})
