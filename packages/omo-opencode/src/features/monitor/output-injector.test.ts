import { describe, expect, test } from "bun:test"

import { MonitorOutputInjector } from "./output-injector"
import type { MonitorCounters, MonitorRecord, OutputBatch } from "./types"
import type {
  InternalPromptDispatchResult,
  PromptAsyncInput,
  PromptDispatchClient,
} from "@oh-my-opencode/utils/prompt-async-gate/types"

type DispatchCall = {
  source: string
  sessionID: string
  input: PromptAsyncInput
  queueBehavior?: string
  postDispatchHoldMs?: number
  checkStatus?: boolean
  checkToolState?: boolean
}

type FakeMessage = {
  info?: {
    role?: string
    finish?: string
    ended?: string
    time?: { created?: unknown; completed?: unknown }
    agent?: string
    model?: { providerID: string; modelID: string }
  }
  role?: string
  finish?: string
  time?: { created?: unknown }
  parts?: Array<{ type?: string; text?: string; metadata?: Record<string, unknown>; synthetic?: boolean; content?: unknown; state?: { status?: unknown } }>
}

const baseCounters = {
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
    id: "mon_1",
    command: "printf secret",
    label: "build watcher",
    mode: "idle",
    parentSessionId: "parent-1",
    startedAt: new Date("2026-06-15T00:00:00.000Z"),
    status: "running",
    counters: baseCounters,
    ...overrides,
  }
}

function createBatch(batchSeq: number, text = `line-${batchSeq}`): OutputBatch {
  return {
    monitorId: "mon_1",
    batchSeq,
    lines: [{ stream: "stdout", seq: batchSeq, text }],
    stillRunning: true,
  }
}

function createHarness(
  opts: {
    active?: boolean
    messages?: FakeMessage[]
    dispatchResults?: InternalPromptDispatchResult[]
    now?: number
    maxActiveDeferMs?: number
    beforeDispatchReturns?: (call: DispatchCall) => Promise<void>
    beforeLastCheck?: () => void
  } = {},
): {
  injector: MonitorOutputInjector
  calls: DispatchCall[]
  setActive(active: boolean): void
  setMessages(messages: FakeMessage[]): void
  client: PromptDispatchClient
} {
  let active = opts.active ?? false
  let messages = opts.messages ?? []
  const calls: DispatchCall[] = []
  const dispatchResults = [...(opts.dispatchResults ?? [])]
  const client = {
    session: {
      status: async () => ({ data: { "parent-1": { type: active ? "busy" : "idle" } } }),
      messages: async () => ({ data: messages }),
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
    ...(opts.maxActiveDeferMs !== undefined ? { maxActiveDeferMs: opts.maxActiveDeferMs } : {}),
    now: () => opts.now ?? 1_000,
    settleAfterSessionIdle: async () => {},
    dispatchInternalPrompt: async (args) => {
      opts.beforeLastCheck?.()
      if (args.shouldDispatch && !(await args.shouldDispatch())) return { status: "cancelled" }
      calls.push({
        source: args.source,
        sessionID: args.sessionID,
        input: args.input,
        queueBehavior: args.queueBehavior,
        postDispatchHoldMs: args.postDispatchHoldMs,
        checkStatus: args.checkStatus,
        checkToolState: args.checkToolState,
      })
      await opts.beforeDispatchReturns?.(calls[calls.length - 1] as DispatchCall)
      return dispatchResults.shift() ?? { status: "dispatched", response: { ok: true } }
    },
    scheduleFlush: () => {},
  })

  return {
    injector,
    calls,
    client,
    setActive(nextActive: boolean): void {
      active = nextActive
    },
    setMessages(nextMessages: FakeMessage[]): void {
      messages = nextMessages
    },
  }
}

function latestUserMessage(createdAt: number, text = "real user prompt"): FakeMessage {
  return {
    role: "user",
    time: { created: createdAt },
    parts: [{ type: "text", text }],
  }
}

describe("MonitorOutputInjector", () => {
  describe("#given an idle-mode batch while the parent session is active", () => {
    test("#when flushing #then it does not dispatch and keeps the same batch pending", async () => {
      // given
      const record = createRecord({ mode: "idle" })
      const batch = createBatch(1)
      const { injector, calls } = createHarness({ active: true })
      injector.queueBatch(record, batch)

      // when
      await injector.flushMonitor(record.id)

      // then
      expect(calls).toHaveLength(0)
      expect(injector.getPendingBatches(record.id)).toEqual([batch])
      expect(injector.getPendingBatches(record.id)[0]).toBe(batch)
    })
  })

  describe("#given an active batch that later becomes idle", () => {
    test("#when flushing after idle #then it dispatches once with the monitor batch idempotency source", async () => {
      // given
      const record = createRecord({ mode: "idle" })
      const batch = createBatch(2)
      const harness = createHarness({ active: true })
      harness.injector.queueBatch(record, batch)
      await harness.injector.flushMonitor(record.id)
      harness.setActive(false)

      // when
      await harness.injector.flushMonitor(record.id)

      // then
      expect(harness.calls).toHaveLength(1)
      expect(harness.calls[0]?.source).toBe("monitor-output:mon_1:batch-2")
      expect(harness.calls[0]?.queueBehavior).toBe("defer")
      expect(harness.calls[0]?.postDispatchHoldMs).toBeGreaterThan(0)
      expect(harness.calls[0]?.checkStatus).toBe(true)
      expect(harness.calls[0]?.checkToolState).toBe(true)
      expect(harness.injector.getPendingBatches(record.id)).toEqual([])
    })
  })

  describe("#given the same batch sequence is queued twice", () => {
    test("#when flushing with a new sequence afterward #then duplicate seq collapses and new seq dispatches separately", async () => {
      // given
      const record = createRecord()
      const first = createBatch(3)
      const duplicate = createBatch(3, "duplicate")
      const second = createBatch(4)
      const { injector, calls } = createHarness()
      injector.queueBatch(record, first)
      await injector.flushMonitor(record.id)

      // when
      injector.queueBatch(record, duplicate)
      injector.queueBatch(record, second)
      await injector.flushMonitor(record.id)

      // then
      expect(calls.map((call) => call.source)).toEqual(["monitor-output:mon_1:batch-3", "monitor-output:mon_1:batch-4"])
    })
  })

  describe("#given a batch arrives while the previous batch is being dispatched", () => {
    test("#when the dispatch settles #then the new batch stays pending and its flush delivers it", async () => {
      // given
      const record = createRecord()
      const first = createBatch(1)
      const second = createBatch(2)
      let injector: MonitorOutputInjector | undefined
      const harness = createHarness({
        beforeDispatchReturns: async (call) => {
          if (call.source === "monitor-output:mon_1:batch-1") {
            injector?.queueBatch(record, second)
          }
        },
      })
      injector = harness.injector
      harness.injector.queueBatch(record, first)

      // when
      await harness.injector.flushMonitor(record.id)

      // then
      expect(harness.injector.getPendingBatches(record.id)).toEqual([second])
      await harness.injector.flushMonitor(record.id)
      expect(harness.calls.map((call) => call.source)).toEqual([
        "monitor-output:mon_1:batch-1",
        "monitor-output:mon_1:batch-2",
      ])
    })
  })

  describe("#given a real user message races the monitor flush", () => {
    test("#when the latest real user message is recent #then user wins and the monitor batch is requeued", async () => {
      // given
      const record = createRecord()
      const batch = createBatch(5)
      const { injector, calls } = createHarness({ messages: [latestUserMessage(900)], now: 1_000 })
      injector.queueBatch(record, batch)

      // when
      await injector.flushMonitor(record.id)

      // then
      expect(calls).toHaveLength(0)
      expect(injector.getPendingBatches(record.id)[0]).toBe(batch)
    })
  })

  describe("#given live_safe mode while the parent session is active", () => {
    test("#when flushing #then it still defers instead of bypassing the active-session guard", async () => {
      // given
      const record = createRecord({ mode: "live_safe" })
      const batch = createBatch(6)
      const { injector, calls } = createHarness({ active: true })
      injector.queueBatch(record, batch)

      // when
      await injector.flushMonitor(record.id)

      // then
      expect(calls).toHaveLength(0)
      expect(injector.getPendingBatches(record.id)[0]).toBe(batch)
    })
  })

  describe("#given dispatch fails ambiguously after OpenCode may have accepted the message", () => {
    const head = "[vibeterm_metadata]\ncall: vibeterm_monitor_event\nstatus: running\nid: mon_1\nbatch: 7\n[/vibeterm_metadata]"
    test.each([
      ["in the form used before", { text: "<system-reminder>\n[MONITOR EVENT]\n<task-notification>\n<task-id>mon_1</task-id>\n<batch>7</batch>\n</task-notification>\n</system-reminder>\n<!-- OMO_INTERNAL_INITIATOR -->" }],
      ["with its facts in a head", { text: `${head}\n\n---\n\nready`, metadata: { backgroundNotice: { head } } }],
    ])("#when session history contains the accepted monitor message %s #then it does not double-inject", async (_form, accepted) => {
      // given
      const record = createRecord()
      const batch = createBatch(7)
      const { injector, calls } = createHarness({
        dispatchResults: [{ status: "failed", error: new Error("unexpected eof"), dispatchAttempted: true }],
        messages: [{ role: "user", time: { created: 1_000 }, parts: [{ type: "text", ...accepted }] }],
        now: 1_000,
      })
      injector.queueBatch(record, batch)

      // when
      await injector.flushMonitor(record.id)
      injector.queueBatch(record, batch)
      await injector.flushMonitor(record.id)

      // then
      expect(calls).toHaveLength(1)
      expect(injector.getPendingBatches(record.id)).toEqual([])
    })
  })

  describe("#given a running monitor's batch", () => {
    test("#when the parent runs a tool and the busy-parent delay is 0 #then the batch goes into the running turn at once", async () => {
      // given
      const record = createRecord()
      const { injector, calls } = createHarness({
        active: true,
        messages: [
          { info: { role: "user", time: { created: 100 } }, parts: [{ type: "text", text: "go" }] },
          {
            info: { role: "assistant", finish: "tool-calls", time: { created: 200 } },
            parts: [{ type: "tool", state: { status: "running" } }],
          },
        ],
        now: 10_000,
        maxActiveDeferMs: 0,
      })
      injector.queueBatch(record, createBatch(31))

      // when
      await injector.flushMonitor(record.id)

      // then
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ checkStatus: false, checkToolState: false })
    })

    test("#when the parent runs a tool and no busy-parent delay is set #then the batch waits", async () => {
      // given
      const record = createRecord()
      const { injector, calls } = createHarness({
        active: true,
        messages: [
          { info: { role: "user", time: { created: 100 } }, parts: [{ type: "text", text: "go" }] },
          {
            info: { role: "assistant", finish: "tool-calls", time: { created: 200 } },
            parts: [{ type: "tool", state: { status: "running" } }],
          },
        ],
        now: 10_000,
      })
      injector.queueBatch(record, createBatch(32))

      // when
      await injector.flushMonitor(record.id)

      // then
      expect(calls).toHaveLength(0)
    })

    test("#when it dispatches #then it carries the parent's agent and model, so the parent's turn keeps them", async () => {
      // given
      const record = createRecord()
      const { injector, calls } = createHarness({
        messages: [
          {
            info: {
              role: "user",
              agent: "sisyphus",
              model: { providerID: "openai", modelID: "gpt-parent" },
              time: { created: 100 },
            },
            parts: [{ type: "text", text: "go" }],
          },
          {
            info: { role: "assistant", finish: "stop", time: { created: 200 } },
            parts: [{ type: "text", text: "ok" }],
          },
        ],
        now: 10_000,
      })
      injector.queueBatch(record, createBatch(21))

      // when
      await injector.flushMonitor(record.id)

      // then
      expect(calls).toHaveLength(1)
      expect(calls[0]?.input.body).toMatchObject({
        agent: "sisyphus",
        model: { providerID: "openai", modelID: "gpt-parent" },
      })
    })

    test("#when it dispatches #then it wakes the parent: no no-reply flag and no no-reply marker", async () => {
      // given
      const record = createRecord()
      const batch = createBatch(11)
      const { injector, calls } = createHarness({})
      injector.queueBatch(record, batch)

      // when
      await injector.flushMonitor(record.id)

      // then
      expect(calls).toHaveLength(1)
      expect(calls[0]?.input.body.noReply).toBe(false)
      expect(JSON.stringify(calls[0]?.input ?? {})).not.toContain("OMO_INTERNAL_NOREPLY")
    })

    test("#when a prior no-reply monitor message is the latest history entry #then a fresh batch is NOT blocked", async () => {
      // given
      const record = createRecord()
      const priorNoReplyMonitorMessage = {
        role: "user",
        time: { created: 900 },
        parts: [
          {
            type: "text",
            text: "<system-reminder>\n[MONITOR EVENT]\n<task-id>mon_1</task-id>\n<batch>1</batch>\n</system-reminder>\n<!-- OMO_INTERNAL_INITIATOR -->\n<!-- OMO_INTERNAL_NOREPLY -->",
          },
        ],
      }
      const batch = createBatch(12)
      const { injector, calls } = createHarness({ messages: [priorNoReplyMonitorMessage], now: 1_000 })
      injector.queueBatch(record, batch)

      // when
      await injector.flushMonitor(record.id)

      // then
      expect(calls).toHaveLength(1)
    })
  })

  describe("#given the prompt gate returns a non-accepted result", () => {
    test("#when the same batch is retried after reservation #then the same batch object is requeued without changing sequence", async () => {
      // given
      const record = createRecord()
      const batch = createBatch(8)
      const { injector, calls } = createHarness({
        dispatchResults: [
          { status: "reserved", reservedBy: "other-route" },
          { status: "dispatched", response: { ok: true } },
        ],
      })
      injector.queueBatch(record, batch)

      // when
      await injector.flushMonitor(record.id)
      const pendingAfterReserve = injector.getPendingBatches(record.id)[0]
      await injector.flushMonitor(record.id)

      // then
      expect(pendingAfterReserve).toBe(batch)
      expect(calls.map((call) => call.source)).toEqual(["monitor-output:mon_1:batch-8", "monitor-output:mon_1:batch-8"])
    })
  })

  describe("#given a person stopped the parent's turn", () => {
    const stopped = (at: number): FakeMessage[] => [latestUserMessage(at - 20),
      { info: { role: "assistant", finish: "tool-calls", ended: "cancel", time: { created: at - 10, completed: at } }, parts: [{ type: "tool", state: { status: "completed" } }] }]
    const wakes = (calls: DispatchCall[]) => calls.map(({ input }) => input.body.noReply)

    test("#when events from before and after the Stop flush #then the first is stored without a turn and the other starts one", async () => {
      const opts = { now: 1_000, messages: stopped(2_000) }
      const harness = createHarness(opts)
      harness.injector.queueBatch(createRecord(), createBatch(1))
      opts.now = 5_000
      harness.injector.queueBatch(createRecord(), createBatch(2))
      await harness.injector.flushMonitor("mon_1")
      expect(wakes(harness.calls)).toEqual([true, false])
    })

    test("#when opencode stores the Stop only right before the event is sent #then the event is stored without a turn", async () => {
      const opts = { now: 1_000, messages: [], beforeLastCheck: () => harness.setMessages(stopped(2_000)) }
      const harness = createHarness(opts)
      harness.injector.queueBatch(createRecord(), createBatch(1))
      await harness.injector.flushMonitor("mon_1")
      expect(harness.calls).toEqual([])
      opts.now = 5_000
      await harness.injector.flushMonitor("mon_1")
      expect(wakes(harness.calls)).toEqual([true])
    })

    test("#when a monitor's end was waiting #then its item says that it starts no turn", async () => {
      const harness = createHarness({ now: 1_000, messages: stopped(2_000) })
      const record = createRecord()
      harness.injector.queueBatch(record, { ...createBatch(1), stillRunning: false })
      await harness.injector.flushMonitor("mon_1")
      expect(wakes(harness.calls)).toEqual([true])
      expect(record.endOffered).toBe("queue")
    })
  })
})
