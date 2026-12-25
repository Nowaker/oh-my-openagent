import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { tmpdir } from "node:os"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { BackgroundManager } from "../../features/background-agent"
import { acquireForegroundSlot } from "./foreground-slot"

const MODEL = "anthropic/claude-opus-5-5"

describe("a foreground call whose model has no free slot", () => {
  let manager: BackgroundManager
  let holder: string
  const slots = () => manager["concurrencyManager"]
  const acquire = (waitMs: number, abort?: AbortSignal) => acquireForegroundSlot({ manager, model: MODEL, abort, waitMs })

  beforeEach(async () => {
    const session = {
      get: async () => ({ data: { id: "ses_holder" } }),
      status: async () => ({ data: { ses_holder: { type: "busy" } } }),
      messages: async () => ({ data: [] }),
      todo: async () => ({ data: [] }),
      abort: async () => ({}),
    }
    manager = new BackgroundManager({
      pluginContext: unsafeTestValue({ client: { session }, directory: tmpdir() }),
      config: { modelConcurrency: { [MODEL]: 1 } },
      enableParentSessionNotifications: false,
    })
    expect(await acquire(1_000)).toBeUndefined()
    // The slot now belongs to a child that was handed over and may never end.
    const task = await manager.adoptForegroundSession({
      sessionId: "ses_holder",
      parentSessionId: "ses_parent",
      description: "silent work",
      agent: "explore",
      wake: "none",
      startedAt: new Date(),
      heldSlot: MODEL,
    })
    holder = task.id
  })
  afterEach(() => manager.shutdown())

  test("gives up at the limit and says who holds the slot, which stays held", async () => {
    const answer = await acquire(5)
    expect(answer).toStartWith("Task not started")
    expect(answer).toContain(holder)
    expect(answer).toContain("silent work")
    expect(manager.getTask(holder)?.status).toBe("running")
    expect([slots().getCount(MODEL), slots().getQueueLength(MODEL)]).toEqual([1, 0])
  })

  test("ends at once on an abort, however long it may wait", async () => {
    const call = new AbortController()
    const waiting = acquire(Number.POSITIVE_INFINITY, call.signal)
    expect(slots().getQueueLength(MODEL)).toBe(1)
    call.abort()
    expect(await waiting).toStartWith("Task aborted")
    expect([slots().getCount(MODEL), slots().getQueueLength(MODEL)]).toEqual([1, 0])
  })

  test("gives a slot back that it got in the moment of the abort", async () => {
    const call = new AbortController()
    const waiting = acquire(Number.POSITIVE_INFINITY, call.signal)
    slots().release(MODEL)
    call.abort()
    expect(await waiting).toStartWith("Task aborted")
    expect([slots().getCount(MODEL), slots().getQueueLength(MODEL)]).toEqual([0, 0])
  })

  test("gets the slot once it is free", async () => {
    const waiting = acquire(60_000)
    await manager.cancelTask(holder, { source: "test", skipNotification: true })
    expect(await waiting).toBeUndefined()
    expect(slots().getCount(MODEL)).toBe(1)
  })
})
