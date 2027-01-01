import { describe, expect, test } from "bun:test"
import { formatBackgroundNotice, noticeWire } from "@oh-my-opencode/utils/background-notice"

import { HOST_NOTICE_SINK_KEY, hostNoticeSink, type HostNoticeInput, type HostNoticeResult } from "./host-notice"
import { MonitorOutputInjector } from "./output-injector"
import type { MonitorCounters, MonitorRecord, OutputBatch } from "./types"
import type {
  InternalPromptDispatchArgs,
  InternalPromptDispatchResult,
  PromptAsyncInput,
  PromptDispatchClient,
} from "@oh-my-opencode/utils/prompt-async-gate/types"

type DispatchCall = {
  source: string
  sessionID: string
  queueBehavior?: string
  postDispatchHoldMs?: number
  checkStatus?: boolean
  checkToolState?: boolean
  input: PromptAsyncInput
}

type FakeMessage = {
  role?: string
  time?: { created?: unknown }
  parts?: Array<{ type?: string; text?: string; synthetic?: boolean; metadata?: unknown; content?: unknown; state?: { status?: unknown } }>
}

type ScheduledFlush = {
  monitorId: string
  delayMs: number
  operation: () => Promise<void>
}

type Harness = {
  injector: MonitorOutputInjector
  calls: DispatchCall[]
  scheduledFlushes: ScheduledFlush[]
  reads: { status: number; history: number }
  setActive(active: boolean): void
  setNow(now: number): void
  setMessages(messages: FakeMessage[]): void
}

const counters = {
  totalLines: 1,
  matchedLines: 1,
  unmatchedLines: 0,
  droppedMatched: 0,
  droppedUnmatched: 0,
  bytesDropped: 0,
  lastSequence: 1,
} satisfies MonitorCounters

function createRecord(overrides: Partial<MonitorRecord> = {}): MonitorRecord {
  return {
    id: "mon_route",
    command: "bun test --watch",
    label: "route regression monitor",
    mode: "idle",
    parentSessionId: "parent-route",
    startedAt: new Date("2026-06-15T00:00:00.000Z"),
    status: "running",
    counters,
    ...overrides,
  }
}

function createBatch(batchSeq: number, text = `matched-${batchSeq}`): OutputBatch {
  return {
    monitorId: "mon_route",
    batchSeq,
    lines: [{ stream: "stdout", seq: batchSeq, text }],
    stillRunning: true,
  }
}

function createRecentUserMessage(createdAt: number): FakeMessage {
  return {
    role: "user",
    time: { created: createdAt },
    parts: [{ type: "text", text: "real user message" }],
  }
}

function createHarness(
  opts: {
    active?: boolean
    messages?: FakeMessage[]
    now?: number
    dispatchResults?: InternalPromptDispatchResult[]
    dispatchFn?: (args: InternalPromptDispatchArgs<PromptAsyncInput>) => Promise<InternalPromptDispatchResult>
    maxActiveDeferMs?: number
    hostNotice?: (input: HostNoticeInput) => Promise<HostNoticeResult>
    onResolvePromptContext?: () => void
    hostNoticeTimeoutMs?: number
  } = {},
): Harness {
  let active = opts.active ?? false
  let messages = opts.messages ?? []
  let now = opts.now ?? 1_000
  const calls: DispatchCall[] = []
  const scheduledFlushes: ScheduledFlush[] = []
  const reads = { status: 0, history: 0 }
  const dispatchResults = [...(opts.dispatchResults ?? [])]
  const hostNotice = opts.hostNotice
  const client = {
    session: {
      status: async () => {
        reads.status += 1
        return { data: { "parent-route": { type: active ? "busy" : "idle" } } }
      },
      messages: async () => {
        reads.history += 1
        return { data: messages }
      },
      promptAsync: async (_input: PromptAsyncInput) => ({ ok: true }),
    },
  } satisfies PromptDispatchClient & {
    session: {
      status: () => Promise<unknown>
      messages: (input: { path: { id: string }; query: { directory: string; limit?: number } }) => Promise<unknown>
      promptAsync: (input: PromptAsyncInput) => Promise<unknown>
    }
  }

  const injector = new MonitorOutputInjector({
    client,
    directory: "/repo",
    pendingRetryMs: 25,
    acceptedMessageSkewMs: 50,
    userMessageInProgressWindowMs: 500,
    postDispatchHoldMs: 250,
    now: () => now,
    ...(opts.hostNoticeTimeoutMs === undefined ? {} : { hostNoticeTimeoutMs: opts.hostNoticeTimeoutMs }),
    resolvePromptContext: async () => {
      opts.onResolvePromptContext?.()
      return {}
    },
    ...(opts.maxActiveDeferMs === undefined ? {} : { maxActiveDeferMs: opts.maxActiveDeferMs }),
    hostNoticeSink: () => (hostNotice ? { deliver: hostNotice } : null),
    settleAfterSessionIdle: async () => {},
    dispatchInternalPrompt: async (args) => {
      calls.push({
        source: args.source,
        sessionID: args.sessionID,
        queueBehavior: args.queueBehavior,
        postDispatchHoldMs: args.postDispatchHoldMs,
        checkStatus: args.checkStatus,
        checkToolState: args.checkToolState,
        input: args.input,
      })
      if (opts.dispatchFn) {
        return opts.dispatchFn(args)
      }
      return dispatchResults.shift() ?? { status: "dispatched", response: { ok: true } }
    },
    scheduleFlush: (monitorId, delayMs, operation) => {
      scheduledFlushes.push({ monitorId, delayMs, operation })
    },
  })

  return {
    injector,
    calls,
    scheduledFlushes,
    reads,
    setActive(nextActive: boolean): void {
      active = nextActive
    },
    setNow(nextNow: number): void {
      now = nextNow
    },
    setMessages(nextMessages: FakeMessage[]): void {
      messages = nextMessages
    },
  }
}

function createDeferredDispatch(): {
  promise: Promise<InternalPromptDispatchResult>
  resolve(value: InternalPromptDispatchResult): void
} {
  let resolveDispatch: ((value: InternalPromptDispatchResult) => void) | undefined
  const promise = new Promise<InternalPromptDispatchResult>((resolve) => {
    resolveDispatch = resolve
  })
  return {
    promise,
    resolve(value): void {
      if (!resolveDispatch) {
        throw new Error("dispatch promise was not initialized")
      }
      resolveDispatch(value)
    },
  }
}

async function drainMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe("MonitorOutputInjector injection route", () => {
  describe("#given output is produced while the parent session is active", () => {
    test("#when the session later becomes idle #then dispatch is deferred and then delivered exactly once", async () => {
      // given
      const record = createRecord()
      const batch = createBatch(1)
      const harness = createHarness({ active: true })
      harness.injector.queueBatch(record, batch)

      // when
      await harness.injector.flushMonitor(record.id)
      harness.setActive(false)
      await harness.scheduledFlushes[0]?.operation()

      // then
      expect(harness.calls).toHaveLength(1)
      expect(harness.calls[0]?.source).toBe("monitor-output:mon_route:batch-1")
      expect(harness.scheduledFlushes).toHaveLength(2)
      expect(harness.injector.getPendingBatches(record.id)).toEqual([])
    })
  })

  describe("#given an idle parent session and a pending monitor batch", () => {
    test("#when the route flushes #then it dispatches once with required prompt gate options", async () => {
      // given
      const record = createRecord()
      const batch = createBatch(2)
      const harness = createHarness()
      harness.injector.queueBatch(record, batch)

      // when
      await harness.injector.flushMonitor(record.id)
      harness.injector.queueBatch(record, batch)
      await harness.injector.flushMonitor(record.id)

      // then
      expect(harness.calls).toHaveLength(1)
      expect(harness.calls[0]).toMatchObject({
        source: "monitor-output:mon_route:batch-2",
        sessionID: "parent-route",
        queueBehavior: "defer",
        postDispatchHoldMs: 250,
        checkStatus: true,
        checkToolState: true,
      })
      expect(harness.injector.getPendingBatches(record.id)).toEqual([])
    })
  })

  describe("#given two concurrent flushes target the same batch sequence", () => {
    test("#when dispatch is still in flight #then the same source is sent through the route once", async () => {
      // given
      const record = createRecord()
      const batch = createBatch(3)
      const deferred = createDeferredDispatch()
      const harness = createHarness({ dispatchFn: async () => deferred.promise })
      harness.injector.queueBatch(record, batch)

      // when
      const firstFlush = harness.injector.flushMonitor(record.id)
      const secondFlush = harness.injector.flushMonitor(record.id)
      await drainMicrotasks()
      deferred.resolve({ status: "dispatched", response: { ok: true } })
      await Promise.all([firstFlush, secondFlush])

      // then
      expect(harness.calls.map((call) => call.source)).toEqual(["monitor-output:mon_route:batch-3"])
      expect(harness.injector.getPendingBatches(record.id)).toEqual([])
    })
  })

  describe("#given a session error arrives after a monitor dispatch attempt", () => {
    test("#when the same batch is requeued #then delivered source tracking prevents a second injection", async () => {
      // given
      const record = createRecord()
      const batch = createBatch(4)
      const harness = createHarness()
      harness.injector.queueBatch(record, batch)
      await harness.injector.flushMonitor(record.id)

      // when
      harness.injector.queueBatch(record, batch)
      await harness.injector.flushMonitor(record.id)

      // then
      expect(harness.calls.map((call) => call.source)).toEqual(["monitor-output:mon_route:batch-4"])
      expect(harness.injector.getPendingBatches(record.id)).toEqual([])
    })
  })

  describe("#given a real user message races a pending monitor batch", () => {
    test("#when the user message is still fresh #then user ordering wins until the next idle flush", async () => {
      // given
      const record = createRecord()
      const batch = createBatch(5)
      const harness = createHarness({ messages: [createRecentUserMessage(900)], now: 1_000 })
      harness.injector.queueBatch(record, batch)

      // when
      await harness.injector.flushMonitor(record.id)
      harness.setMessages([])
      await harness.scheduledFlushes[0]?.operation()

      // then
      expect(harness.calls.map((call) => call.source)).toEqual(["monitor-output:mon_route:batch-5"])
      expect(harness.scheduledFlushes).toHaveLength(2)
      expect(harness.injector.getPendingBatches(record.id)).toEqual([])
    })
  })

  describe("#given idle-mode output arrives with no explicit flush trigger", () => {
    test("#when queueBatch runs for an idle-mode record #then it schedules a flush that delivers exactly once without any session.idle", async () => {
      // given
      const record = createRecord({ mode: "idle" })
      const batch = createBatch(6)
      const harness = createHarness({ active: false })

      // when: only queueBatch runs - no explicit flushMonitor, no session.idle event
      harness.injector.queueBatch(record, batch)

      // then: the queue itself scheduled a flush, and running it delivers exactly once
      expect(harness.scheduledFlushes).toHaveLength(1)
      await harness.scheduledFlushes[0]?.operation()
      expect(harness.calls.map((call) => call.source)).toEqual(["monitor-output:mon_route:batch-6"])
      expect(harness.injector.getPendingBatches(record.id)).toEqual([])
    })
  })
})

describe("MonitorOutputInjector host notice route", () => {
  function recordingSink(results: HostNoticeResult[] = []) {
    const notices: HostNoticeInput[] = []
    return {
      notices,
      deliver: async (input: HostNoticeInput): Promise<HostNoticeResult> => {
        notices.push(input)
        return results.shift() ?? { kind: "accepted" }
      },
    }
  }

  describe("#given the host publishes a notice sink and the parent session is idle", () => {
    test("#when a batch flushes #then the host queues it under the batch's key and nothing is prompted directly", async () => {
      // given
      const record = createRecord()
      const batch = createBatch(11, "build finished")
      const sink = recordingSink()
      const harness = createHarness({ maxActiveDeferMs: 0, hostNotice: sink.deliver })
      harness.injector.queueBatch(record, batch)

      // when
      await harness.injector.flushMonitor(record.id)
      harness.injector.queueBatch(record, batch)
      await harness.injector.flushMonitor(record.id)

      // then
      expect(harness.calls).toEqual([])
      expect(sink.notices).toHaveLength(1)
      expect(sink.notices[0]).toMatchObject({ sessionID: "parent-route", key: "monitor-output:mon_route:batch-11" })
      expect(sink.notices[0]?.text).toStartWith("[vibeterm_metadata]\ncall: vibeterm_monitor_event\nstatus: running\n")
      expect(sink.notices[0]?.text).toContain("build finished")
      expect(sink.notices[0]?.text).not.toContain("<!--")
      expect(harness.injector.getPendingBatches(record.id)).toEqual([])
    })

    test("#when the host asks for a retry #then the batch stays pending and the next flush hands it over once", async () => {
      // given
      const record = createRecord()
      const batch = createBatch(12)
      const sink = recordingSink([{ kind: "retry", error: "home changed" }])
      const harness = createHarness({ maxActiveDeferMs: 0, hostNotice: sink.deliver })
      harness.injector.queueBatch(record, batch)

      // when
      await harness.injector.flushMonitor(record.id)

      // then
      expect(harness.injector.getPendingBatches(record.id)).toEqual([batch])
      const retry = harness.scheduledFlushes.at(-1)
      expect(retry?.delayMs).toBe(25)
      harness.setNow(1_025)
      await retry?.operation()
      expect(sink.notices.map((notice) => notice.key)).toEqual([
        "monitor-output:mon_route:batch-12",
        "monitor-output:mon_route:batch-12",
      ])
      expect(harness.calls).toEqual([])
      expect(harness.injector.getPendingBatches(record.id)).toEqual([])
    })

    test("#when the host keeps asking for a retry #then the wait doubles and later batches stay behind the first", async () => {
      // given
      const record = createRecord()
      const sink = recordingSink([
        { kind: "retry", error: "history is changing" },
        { kind: "retry", error: "history is changing" },
      ])
      const harness = createHarness({ maxActiveDeferMs: 0, hostNotice: sink.deliver })
      const handed = () => sink.notices.map((notice) => notice.key.split(":batch-")[1])
      harness.injector.queueBatch(record, createBatch(1))
      await harness.injector.flushMonitor(record.id)

      // when a later batch arrives before the wait is over
      harness.injector.queueBatch(record, createBatch(2))
      harness.setNow(1_010)
      await harness.scheduledFlushes.at(-1)?.operation()

      // then nothing is handed over until the wait ends
      expect(handed()).toEqual(["1"])
      expect(harness.scheduledFlushes.at(-1)?.delayMs).toBe(15)
      harness.setNow(1_025)
      await harness.scheduledFlushes.at(-1)?.operation()
      expect(handed()).toEqual(["1", "1"])
      expect(harness.scheduledFlushes.at(-1)?.delayMs).toBe(50)
      harness.setNow(1_075)
      await harness.scheduledFlushes.at(-1)?.operation()
      expect(handed()).toEqual(["1", "1", "1", "2"])
      expect(harness.calls).toEqual([])
      expect(harness.injector.getPendingBatches(record.id)).toEqual([])
    })

    test("#when the host asks for retries for hours #then the wait stops growing at a minute", async () => {
      // given
      const record = createRecord()
      const harness = createHarness({
        maxActiveDeferMs: 0,
        hostNotice: async () => ({ kind: "retry", error: "history is changing" }),
      })
      harness.injector.queueBatch(record, createBatch(1))

      // when
      let now = 1_000
      for (let attempt = 0; attempt < 20; attempt += 1) {
        harness.setNow(now)
        await harness.scheduledFlushes.at(-1)?.operation()
        now += harness.scheduledFlushes.at(-1)?.delayMs ?? 0
      }

      // then
      expect(harness.scheduledFlushes.at(-1)?.delayMs).toBe(60_000)
    })

    test("#when the host drops a batch #then it is neither prompted nor retried, and the next batch still goes", async () => {
      // given
      const record = createRecord()
      const dropped = createBatch(1)
      const sink = recordingSink([{ kind: "drop", code: "session-archived", error: "the session is archived" }])
      const harness = createHarness({ maxActiveDeferMs: 0, hostNotice: sink.deliver })
      harness.injector.queueBatch(record, dropped)
      harness.injector.queueBatch(record, createBatch(2))

      // when
      await harness.injector.flushMonitor(record.id)
      harness.injector.queueBatch(record, dropped)
      await harness.injector.flushMonitor(record.id)

      // then
      expect(sink.notices.map((notice) => notice.key)).toEqual([
        "monitor-output:mon_route:batch-1",
        "monitor-output:mon_route:batch-2",
      ])
      expect(harness.calls).toEqual([])
      expect(harness.injector.getPendingBatches(record.id)).toEqual([])
    })

    test.each([
      { when: "is queued while the first is being handed over", queuedTogether: false },
      { when: "was queued together with the first", queuedTogether: true },
    ])("#when a second flush runs and its batch $when #then the host still accepts them in order", async (scenario) => {
      // given
      const record = createRecord()
      const accepted: string[] = []
      const firstHanded = Promise.withResolvers<void>()
      const firstAnswer = Promise.withResolvers<void>()
      const harness = createHarness({
        maxActiveDeferMs: 0,
        hostNotice: async (input) => {
          if (input.key.endsWith(":batch-1")) {
            firstHanded.resolve()
            await firstAnswer.promise
          }
          accepted.push(input.key)
          return { kind: "accepted" }
        },
      })
      harness.injector.queueBatch(record, createBatch(1))
      if (scenario.queuedTogether) harness.injector.queueBatch(record, createBatch(2))

      // when
      const firstFlush = harness.injector.flushMonitor(record.id)
      const earlyFlush = scenario.queuedTogether ? harness.injector.flushMonitor(record.id) : undefined
      await firstHanded.promise
      if (!scenario.queuedTogether) harness.injector.queueBatch(record, createBatch(2))
      await (earlyFlush ?? harness.injector.flushMonitor(record.id))
      firstAnswer.resolve()
      await firstFlush
      await harness.scheduledFlushes.at(-1)?.operation()

      // then
      expect(accepted).toEqual(["monitor-output:mon_route:batch-1", "monitor-output:mon_route:batch-2"])
      expect(harness.injector.getPendingBatches(record.id)).toEqual([])
    })

    test("#when the host never answers #then the batch is offered again under its key and later batches still go", async () => {
      // given
      const record = createRecord()
      const offered: string[] = []
      const harness = createHarness({
        maxActiveDeferMs: 0,
        hostNoticeTimeoutMs: 1,
        hostNotice: async (input) => {
          offered.push(input.key.split(":batch-")[1] ?? "")
          return offered.length === 1 ? new Promise<HostNoticeResult>(() => {}) : { kind: "accepted" }
        },
      })
      harness.injector.queueBatch(record, createBatch(1))
      harness.injector.queueBatch(record, createBatch(2))

      // when
      await harness.injector.flushMonitor(record.id)
      harness.setNow(1_025)
      await harness.scheduledFlushes.at(-1)?.operation()

      // then
      expect(offered).toEqual(["1", "1", "2"])
      expect(harness.injector.getPendingBatches(record.id)).toEqual([])
    })

    test.each(["never answers", "throws"])(
      "#when a handover %s and the session is busy at the retry #then only the host is offered the batch, after the wait",
      async (failure) => {
        // given
        const record = createRecord()
        const offered: string[] = []
        const harness = createHarness({
          maxActiveDeferMs: 0,
          hostNoticeTimeoutMs: 1,
          hostNotice: async (input) => {
            offered.push(input.key.split(":batch-")[1] ?? "")
            if (offered.length > 1) return { kind: "accepted" }
            if (failure === "throws") throw new Error("inbox store busy")
            return new Promise<HostNoticeResult>(() => {})
          },
        })
        harness.injector.queueBatch(record, createBatch(1))
        await harness.injector.flushMonitor(record.id)
        harness.setActive(true)

        // when a flush comes before the wait is over
        harness.setNow(1_010)
        await harness.scheduledFlushes.at(-1)?.operation()

        // then nobody gets the batch yet
        expect(offered).toEqual(["1"])
        expect(harness.calls).toEqual([])
        expect(harness.scheduledFlushes.at(-1)?.delayMs).toBe(15)
        harness.setNow(1_025)
        await harness.scheduledFlushes.at(-1)?.operation()
        expect(offered).toEqual(["1", "1"])
        expect(harness.calls).toEqual([])
        expect(harness.injector.getPendingBatches(record.id)).toEqual([])
      },
    )

    test("#when a batch must wait for its retry #then a flush reads no message history", async () => {
      // given
      const record = createRecord()
      const sink = recordingSink([{ kind: "retry", error: "history is changing" }])
      const harness = createHarness({ maxActiveDeferMs: 0, hostNotice: sink.deliver })
      harness.injector.queueBatch(record, createBatch(1))
      await harness.injector.flushMonitor(record.id)
      const before = harness.reads.history

      // when
      harness.injector.queueBatch(record, createBatch(2))
      await harness.injector.flushMonitor(record.id)

      // then
      expect(harness.reads.history).toBe(before)
      expect(harness.scheduledFlushes.at(-1)?.delayMs).toBe(25)
      expect(sink.notices).toHaveLength(1)
    })

    test("#when another batch is being handed over #then a flush reads neither status nor history", async () => {
      // given
      const record = createRecord()
      const handed = Promise.withResolvers<void>()
      const answer = Promise.withResolvers<HostNoticeResult>()
      const harness = createHarness({
        maxActiveDeferMs: 0,
        hostNotice: () => {
          handed.resolve()
          return answer.promise
        },
      })
      harness.injector.queueBatch(record, createBatch(1))
      const first = harness.injector.flushMonitor(record.id)
      await handed.promise
      const before = { ...harness.reads }

      // when
      harness.injector.queueBatch(record, createBatch(2))
      await harness.injector.flushMonitor(record.id)

      // then
      expect(harness.reads).toEqual(before)
      answer.resolve({ kind: "accepted" })
      await first
    })

    test("#when the host refuses for hours #then a fixed number of batches wait, the rest are counted, and the end is kept", async () => {
      // given
      const record = createRecord({ eventsDelivered: 101 })
      const sink = recordingSink([{ kind: "retry", error: "history is changing" }])
      const harness = createHarness({ maxActiveDeferMs: 0, hostNotice: sink.deliver })
      harness.injector.queueBatch(record, createBatch(1))
      await harness.injector.flushMonitor(record.id)

      // when
      for (let seq = 2; seq <= 100; seq += 1) harness.injector.queueBatch(record, createBatch(seq))
      harness.injector.queueBatch(record, { ...createBatch(101), stillRunning: false })

      // then
      const waiting = harness.injector.getPendingBatches(record.id)
      expect(waiting.map((batch) => batch.batchSeq)).toEqual([...Array.from({ length: 32 }, (_, index) => index + 1), 101])
      expect(waiting.map((batch) => batch.suppressedEvents ?? 0)).toEqual([...Array(31).fill(0), 68, 0])
      expect(record.eventsDelivered).toBe(33)
      harness.setNow(1_025)
      await harness.scheduledFlushes.at(-1)?.operation()
      expect(sink.notices.at(-2)?.text).toContain("\nsuppressed: 68 events, ")
      expect(harness.injector.getPendingBatches(record.id)).toEqual([])
    })

    test("#when the host throws #then the batch is kept for the next flush", async () => {
      // given
      const record = createRecord()
      const batch = createBatch(13)
      const harness = createHarness({
        maxActiveDeferMs: 0,
        hostNotice: async () => {
          throw new Error("inbox store busy")
        },
      })
      harness.injector.queueBatch(record, batch)

      // when
      await harness.injector.flushMonitor(record.id)

      // then
      expect(harness.calls).toEqual([])
      expect(harness.injector.getPendingBatches(record.id)).toEqual([batch])
    })

    test("#when the host declines the session #then the batch is prompted directly as before", async () => {
      // given
      const record = createRecord()
      const batch = createBatch(14)
      const sink = recordingSink([{ kind: "direct" }])
      const harness = createHarness({ maxActiveDeferMs: 0, hostNotice: sink.deliver })
      harness.injector.queueBatch(record, batch)

      // when
      await harness.injector.flushMonitor(record.id)

      // then
      expect(sink.notices).toHaveLength(1)
      expect(harness.calls.map((call) => call.source)).toEqual(["monitor-output:mon_route:batch-14"])
      expect(harness.injector.getPendingBatches(record.id)).toEqual([])
    })
  })

  describe("#given the host publishes a notice sink and the parent session is running a turn", () => {
    test("#when a batch flushes #then it goes into the running turn and the host is not asked", async () => {
      // given
      const record = createRecord()
      const batch = createBatch(15)
      const sink = recordingSink()
      const harness = createHarness({ active: true, maxActiveDeferMs: 0, hostNotice: sink.deliver })
      harness.injector.queueBatch(record, batch)

      // when
      await harness.injector.flushMonitor(record.id)

      // then
      expect(sink.notices).toEqual([])
      expect(harness.calls).toHaveLength(1)
      expect(harness.calls[0]).toMatchObject({
        source: "monitor-output:mon_route:batch-15",
        checkStatus: false,
        checkToolState: false,
      })
    })

    test("#when the turn ends while the prompt is being prepared #then the batch goes to the host instead", async () => {
      // given
      const record = createRecord()
      const sink = recordingSink()
      const harness = createHarness({
        active: true,
        maxActiveDeferMs: 0,
        hostNotice: sink.deliver,
        onResolvePromptContext: () => harness.setActive(false),
      })
      harness.injector.queueBatch(record, createBatch(16))

      // when
      await harness.injector.flushMonitor(record.id)

      // then
      expect(harness.calls).toEqual([])
      expect(sink.notices.map((notice) => notice.key)).toEqual(["monitor-output:mon_route:batch-16"])
      expect(harness.injector.getPendingBatches(record.id)).toEqual([])
    })
  })
})

describe("MonitorOutputInjector prompting a session itself", () => {
  test("#given the engine refuses the prompt for good #then the wait between tries doubles and later batches stay behind", async () => {
    // given
    const refused: InternalPromptDispatchResult = {
      status: "failed",
      error: { name: "SessionArchivedError", data: { message: "the session is archived" } },
      dispatchAttempted: true,
    }
    const record = createRecord()
    const harness = createHarness({ dispatchResults: [refused, refused] })
    harness.injector.queueBatch(record, createBatch(1))
    await harness.injector.flushMonitor(record.id)
    const historyReads = harness.reads.history

    // when a later batch arrives during the wait
    harness.injector.queueBatch(record, createBatch(2))
    await harness.injector.flushMonitor(record.id)

    // then
    expect(harness.calls).toHaveLength(1)
    expect(harness.reads.history).toBe(historyReads)
    harness.setNow(1_025)
    await harness.scheduledFlushes.at(-1)?.operation()
    expect(harness.scheduledFlushes.at(-1)?.delayMs).toBe(50)
    harness.setNow(1_075)
    await harness.scheduledFlushes.at(-1)?.operation()
    expect(harness.calls.map((call) => call.source.split(":batch-")[1])).toEqual(["1", "1", "1", "2"])
  })
})

describe("MonitorOutputInjector after a mid-turn prompt timed out", () => {
  const timedOut: InternalPromptDispatchResult = {
    status: "failed",
    error: new Error("[prompt-async-gate] promptAsync dispatch timed out after 30000ms"),
    dispatchAttempted: true,
  }

  async function timedOutThenIdle() {
    const record = createRecord()
    const batch = createBatch(17)
    const offered: string[] = []
    const harness = createHarness({
      active: true,
      maxActiveDeferMs: 0,
      dispatchResults: [timedOut],
      hostNotice: async (input) => {
        offered.push(input.key)
        return { kind: "accepted" }
      },
    })
    harness.injector.queueBatch(record, batch)
    await harness.injector.flushMonitor(record.id)
    harness.setActive(false)
    await harness.scheduledFlushes.at(-1)?.operation()
    return { record, harness, offered }
  }

  test("#given the prompt was stored after all #then the host is never offered the batch", async () => {
    // given
    const { record, harness, offered } = await timedOutThenIdle()
    expect(offered).toEqual([])
    const text = harness.calls[0]?.input.body.parts[0]
    harness.setMessages([{ role: "user", time: { created: 1_001 }, parts: [text as { type: string; text: string }] }])

    // when
    harness.setNow(16_000)
    await harness.scheduledFlushes.at(-1)?.operation()

    // then
    expect(offered).toEqual([])
    expect(harness.calls).toHaveLength(1)
    expect(harness.injector.getPendingBatches(record.id)).toEqual([])
  })

  const notice = (call: "vibeterm_monitor_event" | "background_task") => formatBackgroundNotice({ call, status: "event", from: "program",
    fields: [["id", "mon_route"], ["batch", "17"]], body: "matched-17" })
  const marked = (text: string) => ({ type: "text", text: noticeWire(text)?.text, metadata: { backgroundNotice: noticeWire(text)?.mark } })

  test.each([
    ["the notice itself, marked as one", marked(notice("vibeterm_monitor_event")), []],
    ["an example of it that a person pasted", { type: "text", text: notice("vibeterm_monitor_event") }, ["monitor-output:mon_route:batch-17"]],
    ["another call's notice with the same id and batch", marked(notice("background_task")), ["monitor-output:mon_route:batch-17"]],
  ])("#given the history holds %s #then only a proven notice of the batch stops it from being offered", async (_what, part, expected) => {
    // given
    const { record, harness, offered } = await timedOutThenIdle()
    harness.setMessages([{ role: "user", time: { created: 1_001 }, parts: [part] }])

    // when
    harness.setNow(16_000)
    await harness.scheduledFlushes.at(-1)?.operation()

    // then
    expect(offered).toEqual(expected)
    expect(harness.injector.getPendingBatches(record.id)).toEqual([])
  })

  test("#given the prompt never arrived #then the host gets the batch once the duplicate window is over", async () => {
    // given
    const { record, harness, offered } = await timedOutThenIdle()
    expect(offered).toEqual([])
    expect(harness.scheduledFlushes.at(-1)?.delayMs).toBe(15_000)

    // when
    harness.setNow(16_000)
    await harness.scheduledFlushes.at(-1)?.operation()

    // then
    expect(offered).toEqual(["monitor-output:mon_route:batch-17"])
    expect(harness.injector.getPendingBatches(record.id)).toEqual([])
  })
})

describe("MonitorOutputInjector retrying a timed-out prompt into a running turn", () => {
  const timedOut: InternalPromptDispatchResult = {
    status: "failed",
    error: new Error("[prompt-async-gate] promptAsync dispatch timed out after 30000ms"),
    dispatchAttempted: true,
  }

  async function timedOutWhileBusy() {
    const record = createRecord()
    const harness = createHarness({ active: true, maxActiveDeferMs: 0, dispatchResults: [timedOut] })
    harness.injector.queueBatch(record, createBatch(17))
    await harness.injector.flushMonitor(record.id)
    expect(harness.calls).toHaveLength(1)
    return { record, harness }
  }

  test("#given the prompt was stored after all #then it is not prompted again", async () => {
    // given
    const { record, harness } = await timedOutWhileBusy()
    const text = harness.calls[0]?.input.body.parts[0]
    harness.setMessages([{ role: "user", time: { created: 1_001 }, parts: [text as { type: string; text: string }] }])

    // when
    harness.setNow(16_000)
    await harness.scheduledFlushes.at(-1)?.operation()

    // then
    expect(harness.calls).toHaveLength(1)
    expect(harness.injector.getPendingBatches(record.id)).toEqual([])
  })

  test("#given the prompt never arrived #then it is prompted once more after the duplicate window", async () => {
    // given
    const { record, harness } = await timedOutWhileBusy()

    // when
    await harness.scheduledFlushes.at(-1)?.operation()

    // then
    expect(harness.calls).toHaveLength(1)
    expect(harness.scheduledFlushes.at(-1)?.delayMs).toBe(15_000)

    // when
    harness.setNow(16_000)
    await harness.scheduledFlushes.at(-1)?.operation()

    // then
    expect(harness.calls).toHaveLength(2)
    expect(harness.injector.getPendingBatches(record.id)).toEqual([])
  })
})

describe("hostNoticeSink", () => {
  function withPublished<T>(value: unknown, read: () => T): T {
    const previous = Reflect.get(globalThis, HOST_NOTICE_SINK_KEY)
    Reflect.set(globalThis, HOST_NOTICE_SINK_KEY, value)
    try {
      return read()
    } finally {
      if (previous === undefined) Reflect.deleteProperty(globalThis, HOST_NOTICE_SINK_KEY)
      else Reflect.set(globalThis, HOST_NOTICE_SINK_KEY, previous)
    }
  }

  test("#given nothing published #then there is no sink", () => {
    expect(withPublished(undefined, hostNoticeSink)).toBeNull()
  })

  test("#given a value without deliver #then there is no sink", () => {
    expect(withPublished({ version: 1 }, hostNoticeSink)).toBeNull()
  })

  test("#given a sink that answers something unknown #then the batch is retried rather than lost", async () => {
    const sink = withPublished({ deliver: async () => ({ kind: "queued-elsewhere" }) }, hostNoticeSink)
    expect(await sink?.deliver({ sessionID: "s", key: "k", text: "t" })).toMatchObject({ kind: "retry" })
  })
})
