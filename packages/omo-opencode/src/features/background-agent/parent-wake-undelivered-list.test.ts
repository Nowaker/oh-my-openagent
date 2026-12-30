/// <reference types="bun-types" />
import { afterEach, describe, expect, jest, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRunningJobsLedger } from "../running-jobs/wiring"
import { releaseAllPromptAsyncReservationsForTesting } from "../../hooks/shared/prompt-async-gate"
import { ParentWakeNotifier } from "./parent-wake-notifier"
import type { ParentWakeSessionMessage } from "./parent-wake-session-message"
import { createInternalAgentTextPart, withInternalNoReplyMarker } from "../../shared"
import { ParentWakeDispatchedTracker } from "./parent-wake-dispatched-tracker"
import { identifyRunWakePart, recoveryPointerText, runWakePromptPart, storedRunNotice, terminalRunIDs } from "./parent-wake-run-notice"
import { readParentWakeSessionMessages } from "./parent-wake-session-inspector"
import { reconcileRunNotice } from "./parent-wake-run-dispatch"

type ParentWakeNotifierClientForTest = ConstructorParameters<typeof ParentWakeNotifier>[0]["client"]

const NOTICE = "<system-reminder>\n[BACKGROUND TASK COMPLETED]\n[ALL BACKGROUND TASKS COMPLETE]\n</system-reminder>"
const PARENT = "ses_parent_undelivered"

afterEach(() => {
  releaseAllPromptAsyncReservationsForTesting()
})

type Session = ParentWakeNotifierClientForTest["session"]

function createNotifier(
  promptAsync: Session["promptAsync"],
  messages: Session["messages"] = async () => ({
    data: [{ info: { role: "assistant", finish: "stop", time: { created: Date.now() - 10_000 } } }],
  }),
  failureRequeueWindowMs = 60_000,
  status: Session["status"] = async () => ({ data: {} }),
  get?: Session["get"],
): ParentWakeNotifier {
  const client: ParentWakeNotifierClientForTest = {
    session: {
      messages,
      status,
      promptAsync,
      ...(get ? { get } : {}),
    },
  }
  return new ParentWakeNotifier(
    {
      client,
      directory: "/tmp/test-omo",
      enqueueNotificationForParent: async (_sessionID, operation) => {
        await operation()
      },
    },
    {
      pendingRetryMs: 1_000,
      acceptedMessageSkewMs: 100,
      toolCallDeferMaxMs: 5_000,
      failureRequeueWindowMs,
      userMessageInProgressWindowMs: 0,
      parentSessionActivityInProgressWindowMs: 1_000,
    },
  )
}

describe("ParentWakeNotifier.listUndeliveredWakes", () => {
  test("#given a wake from reservation to dispatch #then the parent is listed at every step, with its notice once queued, until the wake is cleared", async () => {
    let releaseDispatch: () => void = () => {}
    const dispatchStarted = Promise.withResolvers<void>()
    const notifier = createNotifier(() => {
      dispatchStarted.resolve()
      return new Promise((resolve) => {
        releaseDispatch = () => resolve({ data: {} })
      })
    })

    // given: the child just went terminal, its wake not written yet
    notifier.reserveNotificationPreparation(PARENT)
    expect(notifier.listUndeliveredWakes()).toEqual([{ sessionID: PARENT, notifications: [] }])

    // when: the wake is queued and the reservation released
    notifier.queuePendingParentWake(PARENT, NOTICE, {}, true, 60_000)
    notifier.releaseNotificationPreparation(PARENT)
    // then
    expect(notifier.listUndeliveredWakes().map((wake) => [wake.sessionID, wake.notifications])).toEqual([
      [PARENT, [NOTICE]],
    ])

    // when: it is mid-dispatch, out of the pending queue
    notifier.clearPendingParentWakeTimer(PARENT)
    const flushing = notifier.flushPendingParentWake(PARENT)
    await dispatchStarted.promise
    // then
    expect(notifier.getPendingParentWakes().has(PARENT)).toBe(false)
    expect(notifier.listUndeliveredWakes().map((wake) => [wake.sessionID, wake.notifications])).toEqual([
      [PARENT, [NOTICE]],
    ])

    // when: dispatched, its turn not answered yet
    releaseDispatch()
    await flushing
    // then
    expect(notifier.getDispatchedParentWakes().has(PARENT)).toBe(true)
    expect(notifier.listUndeliveredWakes().map((wake) => [wake.sessionID, wake.notifications])).toEqual([
      [PARENT, [NOTICE]],
    ])

    // when: the parent's turn consumed it
    notifier.clearDispatchedParentWake(PARENT)
    // then
    expect(notifier.listUndeliveredWakes()).toEqual([])
    notifier.shutdown()
  })
})

const RUN_NOTICE = "<system-reminder>\n[BACKGROUND TASK COMPLETED]\n<run-id>6fef89d4-8bb2-4e7e-81d8-4217d7d3ee33</run-id>\n</system-reminder>"
const NOW = 20_000_000
const orphanedTail: ParentWakeSessionMessage = {
  info: { id: "msg_orphan", role: "user", time: { created: NOW - 600_000 } },
  parts: [{ type: "text", text: "Please carry on" }],
}

test.each(["stored and answered", "stored on older page", "absent", "malformed reasoning time", "malformed retry time"] as const)("full receipt pages: %s", async (scenario) => {
  const receipt = { info: { id: "msg_receipt", role: "user" }, parts: [
    { ...runWakePromptPart(identifyRunWakePart(PARENT, RUN_NOTICE), false), id: "prt_receipt" },
  ] }
  const answer = { info: { role: "assistant", parentID: "msg_receipt", finish: "stop", time: { completed: NOW } },
    parts: [{ type: "text", text: "Handled" }] }
  const history = [...Array.from({ length: 512 }, () => orphanedTail), ...(scenario === "stored and answered" ? [receipt, answer] : [])]
  const malformedPartType = scenario === "malformed reasoning time" ? "reasoning" : scenario === "malformed retry time" ? "retry" : undefined
  const requests: unknown[] = []
  let submissions = 0
  const notifier = createNotifier(async () => { submissions++; return {} }, async ({ query }) => {
    if (query.limit !== 512) return { data: history.slice(-(query.limit ?? 32)) }
    const before = "before" in query ? query.before : undefined
    requests.push(before)
    if (before === "older") return {
      data: scenario === "stored on older page"
        ? [{ ...receipt, parts: receipt.parts.map((part) => ({ ...part, time: null })) }]
        : [orphanedTail],
      response: new Response(null),
    }
    const data = malformedPartType ? [...history.slice(-511), { ...answer, parts: [{ type: malformedPartType, time: null }] }] : history.slice(-512)
    return { data, response: { headers: new Headers({ "x-next-cursor": "older" }) } }
  })
  try {
    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    await notifier.flushPendingParentWake(PARENT)
    expect(submissions).toBe(scenario === "absent" ? 1 : 0)
    if (scenario === "stored and answered") {
      expect(notifier.listUndeliveredWakes()).toEqual([])
      expect(requests).toEqual([undefined])
    }
    if (malformedPartType) {
      expect(requests).toEqual([undefined])
      expect(notifier.listUndeliveredWakes()[0]?.holdReason).toBe("history-unavailable")
    } else if (scenario !== "stored and answered") expect(requests).toContain("older")
    if (scenario === "stored on older page") expect(notifier.listUndeliveredWakes()[0]?.holdReason).toBe("admitted-awaiting-consumption")
  } finally { notifier.shutdown() }
})

test("the receipt timer rechecks a keyed wake even with legacy dispatch pending", async () => {
  jest.useFakeTimers()
  const history: ParentWakeSessionMessage[] = [orphanedTail]
  const notifier = createNotifier(async ({ body }) => {
    history.push({ info: { id: "msg_first_dispatch", role: "user" }, parts: body.parts.map((part, index) => ({ ...part, id: `prt_first${index}` })) })
    return {}
  }, async () => ({ data: history }), 5_000)
  try {
    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    const flush = notifier.flushPendingParentWake(PARENT)
    await drainReady()
    jest.advanceTimersByTime(150)
    await flush
    notifier.queuePendingParentWake(PARENT, NOTICE, {}, true, 60_000)
    jest.advanceTimersByTime(5_000)
    await drainReady()
    jest.advanceTimersByTime(150)
    await drainReady()
    history.push({ info: { parentID: "msg_first_dispatch", role: "assistant", finish: "stop", time: { completed: NOW } },
      parts: [{ type: "text", text: "Handled the keyed notice" }] })
    jest.advanceTimersByTime(5_000)
    await drainReady()
    expect(notifier.listUndeliveredWakes().flatMap((wake) => wake.notifications)).not.toContain(RUN_NOTICE)
  } finally {
    notifier.shutdown()
    jest.useRealTimers()
  }
})

test("an orphaned user tail does not strand an owed wake on a second unbounded history probe", async () => {
  // given: the large transcript can be read for reconciliation, but repeating that read at the prompt gate fails
  const clock = spyOn(Date, "now").mockReturnValue(NOW)
  let fullReads = 0
  const stored: ParentWakeSessionMessage[] = [orphanedTail]
  const notifier = createNotifier(async ({ body }) => {
    stored.push({ info: { role: "user", time: { created: NOW } }, parts: body.parts })
    return { data: {} }
  }, async ({ query }) => {
    if (query.limit === undefined && ++fullReads > 3) throw new Error("full history deadline")
    return { data: query.limit === undefined ? [...stored] : stored.slice(-query.limit) }
  })

  try {
    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    // when
    await notifier.flushPendingParentWake(PARENT)
    // then: the notice has reached the parent's history exactly once
    expect(stored.flatMap(message => message.parts ?? []).filter(part => part.text?.includes(RUN_NOTICE))).toHaveLength(1)
  } finally {
    notifier.shutdown()
    clock.mockRestore()
  }
})

test("an already consumed exact notice is not submitted again when the parent has an orphaned user tail", async () => {
  // given: the exact notice and the parent's answer survived, but the in-memory dispatch tracker did not
  const clock = spyOn(Date, "now").mockReturnValue(NOW)
  const history: ParentWakeSessionMessage[] = []
  const read: Session["messages"] = async ({ query }) => ({ data: history.slice(-(query.limit ?? history.length)) })
  const original = createNotifier(async ({ body }) => {
    history.push({ info: { id: "msg_deposit", role: "user", time: { created: NOW } },
      parts: body.parts.map((part, index) => ({ ...part, id: `prt_deposit${index}` })) })
    return {}
  }, read)
  const submitted: unknown[] = []
  const notifier = createNotifier(async ({ body }) => {
    submitted.push(body)
    return { data: {} }
  }, read)

  try {
    original.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    await original.flushPendingParentWake(PARENT)
    original.shutdown()
    history.push({ info: { role: "assistant", parentID: "msg_deposit", finish: "stop", time: { created: NOW + 1, completed: NOW + 2 } },
      parts: [{ type: "text", text: "I used the result" }] }, orphanedTail)
    clock.mockReturnValue(NOW + 20_000)
    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    // when
    await notifier.flushPendingParentWake(PARENT)
    // then
    expect(submitted).toEqual([])
    expect(notifier.listUndeliveredWakes()).toEqual([])
  } finally {
    original.shutdown()
    notifier.shutdown()
    clock.mockRestore()
  }
})

test("a failed durable read keeps the notice with a history hold instead of admitting it blindly", async () => {
  // given: OpenCode returned an error envelope, not a successful empty history
  const submitted: unknown[] = []
  const notifier = createNotifier(async ({ body }) => {
    submitted.push(body)
    return { data: {} }
  }, async () => ({ error: { name: "HistoryUnavailable" } }))

  try {
    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    // when
    await notifier.flushPendingParentWake(PARENT)
    // then
    expect(submitted).toEqual([])
    expect(notifier.listUndeliveredWakes()).toEqual([
      expect.objectContaining({ sessionID: PARENT, notifications: [RUN_NOTICE], holdReason: "history-unavailable" }),
    ])
  } finally { notifier.shutdown() }
})

test("a late durable receipt settles an ambiguous dispatch without a second submission", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(NOW)
  const started = Promise.withResolvers<void>()
  const fail = Promise.withResolvers<never>()
  const history = [orphanedTail]
  const submitted: Array<Parameters<Session["promptAsync"]>[0]["body"]> = []
  const notifier = createNotifier(async ({ body }) => {
    submitted.push(body)
    started.resolve()
    return fail.promise
  }, async () => ({ data: [...history] }))

  try {
    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    const flushing = notifier.flushPendingParentWake(PARENT)
    await started.promise
    fail.reject(new Error("dispatch timed out"))
    await flushing
    expect(notifier.listUndeliveredWakes()[0]?.holdReason).toBe("admission-unconfirmed")

    clock.mockReturnValue(NOW + 60_000)
    await notifier.flushPendingParentWake(PARENT)
    expect(submitted).toHaveLength(1)
    const first = submitted[0]
    if (!first) throw new Error("no wake was submitted")
    history.push({ info: { id: "msg_admitted", role: "user", time: { created: NOW } },
      parts: first.parts.map((part, index) => ({ ...part, id: `prt_admitted${index}` })) },
      { info: { role: "assistant", parentID: "msg_admitted", finish: "stop", time: { created: NOW + 1, completed: NOW + 2 } },
        parts: [{ type: "text", text: "I used that result" }] })
    await notifier.flushPendingParentWake(PARENT)
    expect(submitted).toHaveLength(1)
    expect(notifier.listUndeliveredWakes()).toEqual([])
  } finally {
    notifier.shutdown()
    clock.mockRestore()
  }
})

const SECOND_RUN_NOTICE = RUN_NOTICE.replace("6fef89d4", "8fef89d4")

test("an unknown final read holds the wake after a successful exact reconciliation", async () => {
  let submissions = 0
  let historyReadable = false
  const notifier = createNotifier(async () => { submissions++; return {} }, async ({ query }) => {
    if (query.limit !== undefined && query.limit <= 256 && !historyReadable) return { error: { name: "GateReadFailed" } }
    return { data: [orphanedTail] }
  })
  try {
    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    await notifier.flushPendingParentWake(PARENT)
    expect(submissions).toBe(0)
    expect(notifier.listUndeliveredWakes()[0]?.holdReason).toBe("prompt-gate-history-unknown")

    historyReadable = true
    await notifier.flushPendingParentWake(PARENT)
    expect(submissions).toBe(1)
  } finally { notifier.shutdown() }
})

test("delimited result text inside a different stored notice is not the owed notification", async () => {
  const history = [{ info: { id: "msg_other", role: "user" }, parts: [{ id: "prt_other",
    ...withInternalNoReplyMarker(createInternalAgentTextPart(`other notification\n\n${RUN_NOTICE}\n\nother payload`)) }] }, orphanedTail]
  const submitted: string[] = []
  const notifier = createNotifier(async ({ body }) => { submitted.push(...body.parts.map(part => part.text)); return {} },
    async () => ({ data: history }))
  try {
    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    await notifier.flushPendingParentWake(PARENT)
    expect(submitted.filter(text => text.includes(RUN_NOTICE))).toHaveLength(1)
  } finally { notifier.shutdown() }
})

test("a noReply notice is not consumed by an unrelated assistant and does not block a fresh notice", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(NOW)
  const history: ParentWakeSessionMessage[] = [orphanedTail]
  const submitted: Array<Parameters<Session["promptAsync"]>[0]["body"]> = []
  const notifier = createNotifier(async ({ body }) => {
    submitted.push(body)
    history.push({ info: { id: body.messageID ?? `msg_wake${submitted.length}`, role: "user" },
      parts: body.parts.map((part, index) => ({ ...part, id: part.id ?? `prt_wake${submitted.length}_${index}` })) })
    return {}
  }, async ({ query }) => ({ data: history.slice(-(query.limit ?? history.length)) }))
  try {
    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, {}, false, 60_000)
    await notifier.flushPendingParentWake(PARENT)
    expect(submitted[0]?.noReply).toBe(true)
    const deposit = history.at(-1)?.info?.id
    history.push({ info: { id: "msg_unrelated", parentID: "msg_orphan", role: "assistant", finish: "stop",
      time: { created: NOW + 1, completed: NOW + 2 } }, parts: [{ type: "text", text: "unrelated output" }] })
    clock.mockReturnValue(NOW + 20_000)

    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    notifier.queuePendingParentWake(PARENT, SECOND_RUN_NOTICE, {}, true, 60_000)
    await notifier.flushPendingParentWake(PARENT)
    const next = submitted[1]?.parts.map(part => part.text).join("\n")
    expect(next).toContain(SECOND_RUN_NOTICE)
    expect(next).not.toContain(RUN_NOTICE)
    expect(next).toContain("<resume-run-id>6fef89d4-")
    expect(history.at(-1)?.info?.id).not.toBe(deposit)
  } finally {
    notifier.shutdown()
    clock.mockRestore()
  }
})

test("two consecutive reply admissions keep independent receipts until each exact answer is stored", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(NOW)
  const history: ParentWakeSessionMessage[] = [orphanedTail]
  const admitted: string[] = []
  const notifier = createNotifier(async ({ body }) => {
    const id = body.messageID ?? `msg_wake${admitted.length}`
    admitted.push(id)
    history.push({ info: { id, role: "user" }, parts: body.parts.map((part, index) => ({ ...part, id: part.id ?? `prt_${id}_${index}` })) })
    return {}
  }, async ({ query }) => ({ data: history.slice(-(query.limit ?? history.length)) }))
  const answer = (parentID: string | undefined) => history.push({ info: { parentID, role: "assistant", finish: "stop",
    time: { created: Date.now(), completed: Date.now() } }, parts: [{ type: "text", text: "answer" }] })
  try {
    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    await notifier.flushPendingParentWake(PARENT)
    clock.mockReturnValue(NOW + 20_000)
    notifier.queuePendingParentWake(PARENT, SECOND_RUN_NOTICE, {}, true, 60_000)
    await notifier.flushPendingParentWake(PARENT)
    expect(admitted).toHaveLength(2)
    expect(notifier.listUndeliveredWakes()[0]?.notifications).toEqual([RUN_NOTICE, SECOND_RUN_NOTICE])

    answer(admitted[1])
    await notifier.flushPendingParentWake(PARENT)
    expect(notifier.listUndeliveredWakes()[0]?.notifications).toEqual([RUN_NOTICE])
    answer(admitted[0])
    await notifier.flushPendingParentWake(PARENT)
    expect(notifier.listUndeliveredWakes()).toEqual([])
    expect(admitted).toHaveLength(2)
  } finally {
    notifier.shutdown()
    clock.mockRestore()
  }
})

test("a later answered input displaces a completed tool-only wake without replaying its result", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(NOW)
  const history: ParentWakeSessionMessage[] = [orphanedTail]
  const submissions: string[] = []
  let busy = false
  const notifier = createNotifier(async ({ body }) => {
    const id = `msg_displace_${submissions.length}`
    submissions.push(body.parts.filter((part) => !("ignored" in part && part.ignored)).map((part) => part.text).join("\n"))
    history.push({ info: { id, role: "user", time: { created: Date.now() } }, parts: body.parts.map((part, index) => ({ ...part, id: `prt_${id}_${index}` })) })
    return {}
  }, async ({ query }) => ({ data: history.slice(-(query.limit ?? history.length)) }), 60_000,
  async () => ({ data: busy ? { [PARENT]: { type: "busy" } } : {} }))
  const answer = (parentID: string, completed: number) => ({ info: { parentID, role: "assistant", finish: "stop",
    time: { created: completed - 1, completed } }, parts: [{ type: "text", text: "answer" }] })
  const inboxInput = (id: string, created: number) => {
    const block = "[vibeterm_metadata]\ncall: vibeterm_prompt_session\n[/vibeterm_metadata]"
    const text = `${block}\n\nunrelated input`
    const mainID = `prt_${id}`
    return { info: { id, role: "user", time: { created } }, parts: [
      { id: mainID, type: "text", text, metadata: { vibeterm: { schema: 1, provenance: { block, modelText: text,
        entries: [{ key: "call", value: { kind: "scalar", value: "vibeterm_prompt_session" } }] } } } },
      { id: `${mainID}_receipt`, type: "text", text: "", synthetic: true, ignored: true,
        metadata: { vibetermInboxReceipt: { version: 1, partIds: [mainID] } } },
    ] }
  }
  try {
    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    await notifier.flushPendingParentWake(PARENT)
    expect(submissions).toHaveLength(1)
    const tool = { info: { parentID: "msg_displace_0", role: "assistant", finish: "tool-calls", time: { created: NOW + 1, completed: NOW + 4 } },
      parts: [{ type: "tool", state: { status: "running", time: { start: NOW + 1, end: NOW + 4 } } }] }
    const latest = inboxInput("msg_latest", NOW + 6)
    const latestTool = { info: { parentID: "msg_latest", role: "assistant", finish: "tool-calls",
      time: { created: NOW + 8, completed: NOW + 9 } }, parts: [{ type: "tool", state: { status: "completed" } }] }
    history.push(tool, inboxInput("msg_distinct", NOW + 5), latest, answer("msg_distinct", NOW + 7),
      latestTool, answer("msg_latest", NOW + 11))
    clock.mockReturnValue(NOW + 20_000)
    await notifier.flushPendingParentWake(PARENT)
    expect(submissions).toHaveLength(1)
    tool.parts[0].state.status = "completed"
    const durableDecision = (complete = true) => reconcileRunNotice({ sessionID: PARENT, notice: RUN_NOTICE,
      history: { messages: history, complete }, wantsReply: true, noReply: false, tracked: false })
    const pointer = identifyRunWakePart(PARENT, RUN_NOTICE, terminalRunIDs(RUN_NOTICE).map(recoveryPointerText).join("\n\n"))
    expect(durableDecision(false).kind).toBe("held")
    const receipt = latest.parts[1]?.metadata.vibetermInboxReceipt
    if (!receipt) throw new Error("missing fixture inbox receipt")
    const partIDs = receipt.partIds
    receipt.partIds = ["prt_wrong"]
    expect(durableDecision().kind).toBe("held")
    receipt.partIds = partIDs
    latestTool.info.time.created = NOW + 3
    expect(durableDecision().kind).toBe("held")
    latestTool.info.time.created = NOW + 8
    tool.parts[0].state.time.end = NOW + 9
    expect(durableDecision().kind).toBe("held")
    tool.parts[0].state.time.end = NOW + 4
    const terminal = history.pop()
    if (!terminal) throw new Error("missing fixture terminal reply")
    history.push({ ...terminal, parts: [{ type: "text", text: "hidden", synthetic: true, ignored: true }] })
    expect(durableDecision().kind).toBe("held")
    history.pop()
    history.push(terminal)
    const original = history[1]
    if (!original?.parts) throw new Error("missing fixture original receipt")
    history[1] = { ...original, parts: [...original.parts, ...original.parts] }
    expect(durableDecision()).toMatchObject({ kind: "held", reason: "stored-notice-conflict" })
    history[1] = original
    expect(durableDecision()).toEqual({ kind: "send", part: pointer })
    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    busy = true
    clock.mockReturnValue(NOW + 120_000)
    await notifier.flushPendingParentWake(PARENT)
    expect(submissions).toHaveLength(1)
    busy = false
    await notifier.flushPendingParentWake(PARENT)
    await notifier.flushPendingParentWake(PARENT)
    expect(submissions).toHaveLength(2)
    expect(submissions[1]).toContain("<resume-run-id>6fef89d4-8bb2-4e7e-81d8-4217d7d3ee33</resume-run-id>")
    expect(submissions[1]).not.toContain(RUN_NOTICE)
    expect(history.at(-1)?.parts?.[0]?.metadata?.omoParentWake).toBe(pointer.key)
    expect(durableDecision().kind).toBe("held")
    expect(notifier.listUndeliveredWakes()).toHaveLength(1)
    history.push({ ...answer("msg_displace_1", NOW + 120_001), parts: [{ type: "text", text: "ignored", ignored: true, synthetic: true }] })
    expect(durableDecision().kind).toBe("held")
    history.pop()
    history.push({ ...answer("msg_displace_1", NOW + 120_001), info: { ...answer("msg_displace_1", NOW + 120_001).info,
      time: { created: NOW + 120_002, completed: NOW + 120_001 } } })
    expect(durableDecision().kind).toBe("held")
    history.pop()
    history.push({ info: { parentID: "msg_displace_1", role: "assistant", finish: "tool-calls", time: { created: NOW + 120_000, completed: NOW + 120_001 } },
      parts: [{ type: "tool", state: { status: "running" } }] })
    history.push({ info: { parentID: "msg_displace_1", role: "assistant", finish: "error", time: { created: NOW + 120_002, completed: NOW + 120_003 } }, parts: [] })
    expect(durableDecision().kind).toBe("held")
    history.pop()
    history.pop()
    history.push({ info: { parentID: "msg_displace_1", role: "assistant", finish: "error", time: { created: NOW + 120_000, completed: NOW + 120_001 } }, parts: [] })
    expect(durableDecision()).toEqual({ kind: "send", part: identifyRunWakePart(PARENT, RUN_NOTICE, pointer.text, 1) })
    history.pop()
    history.push(answer("msg_displace_1", NOW + 120_001))
    expect(durableDecision()).toEqual({ kind: "settled" })
    if (original.parts) {
      const grouped = RUN_NOTICE.replace("</system-reminder>", "<run-id>92fb49a9-1d2a-4b59-a4d9-02ddbf241edf</run-id>\n</system-reminder>")
      const first = identifyRunWakePart(PARENT, grouped)
      const text = terminalRunIDs(grouped).map(recoveryPointerText).join("\n\n")
      const prior = identifyRunWakePart(PARENT, grouped, text)
      const next = identifyRunWakePart(PARENT, grouped, text, 1)
      const restoredHistory = history.slice(0, -2)
      restoredHistory[1] = { ...original, parts: [{ ...runWakePromptPart(first, false), id: "prt_original" }] }
      restoredHistory.push({ info: { role: "user", id: "msg_group_pointer", time: { created: NOW + 120_000 } },
        parts: [{ ...runWakePromptPart(prior, false), id: "prt_group_pointer" }] })
      const sent: unknown[] = []
      const restored = createNotifier(async ({ body }) => { sent.push(body.parts[0]?.metadata); return {} }, async () => ({ data: restoredHistory }))
      try {
        for (const part of [first, prior]) restored.restoreReceipt(PARENT, { notice: grouped, part, shouldReply: true, dispatchedAt: NOW })
        await restored.flushPendingParentWake(PARENT)
        expect(sent).toEqual([])
        restoredHistory.push({ info: { role: "assistant", parentID: "msg_group_pointer", finish: "error",
          time: { created: NOW + 120_000, completed: NOW + 120_001 } }, parts: [] })
        clock.mockReturnValue(NOW + 140_000)
        await restored.flushPendingParentWake(PARENT)
        expect(sent).toEqual([{ omoParentWake: next.key }])
      } finally { restored.shutdown() }
    }
    await notifier.flushPendingParentWake(PARENT)
    expect(notifier.listUndeliveredWakes()).toEqual([])
    expect(submissions).toHaveLength(2)
  } finally {
    notifier.shutdown()
    clock.mockRestore()
  }
})

test("a fresh notice in a batch with an unconsumed reply admission is still submitted", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(NOW)
  const history: ParentWakeSessionMessage[] = [orphanedTail]
  const submitted: string[] = []
  const notifier = createNotifier(async ({ body }) => {
    submitted.push(body.parts.map(part => part.text).join("\n"))
    history.push({ info: { id: body.messageID ?? `msg_wake${submitted.length}`, role: "user" },
      parts: body.parts.map((part, index) => ({ ...part, id: part.id ?? `prt_wake${submitted.length}_${index}` })) })
    return {}
  }, async ({ query }) => ({ data: history.slice(-(query.limit ?? history.length)) }))
  try {
    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    await notifier.flushPendingParentWake(PARENT)
    clock.mockReturnValue(NOW + 20_000)
    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    notifier.queuePendingParentWake(PARENT, SECOND_RUN_NOTICE, {}, true, 60_000)
    await notifier.flushPendingParentWake(PARENT)
    expect(submitted).toHaveLength(2)
    expect(submitted[1]).toContain(SECOND_RUN_NOTICE)
    expect(submitted[1]).not.toContain(RUN_NOTICE)
  } finally {
    notifier.shutdown()
    clock.mockRestore()
  }
})

const providerOut = (parentID: string, created: number, completed: number): ParentWakeSessionMessage => ({
  info: { role: "assistant", parentID, time: { created, completed }, error: { name: "APIError",
    data: { message: "Every ChatGPT account this Meridian owns is spent or unavailable.", statusCode: 503, isRetryable: true } } },
  parts: [],
})

test("a reply that failed with a provider error is pointed at again only after a doubling back-off or a turn that ran", () => {
  // given: the notice was stored and its turn failed with a provider error at NOW + 2s
  const pointerText = terminalRunIDs(RUN_NOTICE).map(recoveryPointerText).join("\n\n")
  const history: ParentWakeSessionMessage[] = [orphanedTail,
    { info: { id: "msg_notice", role: "user", time: { created: NOW } },
      parts: [{ ...runWakePromptPart(identifyRunWakePart(PARENT, RUN_NOTICE), false), id: "prt_notice" }] },
    providerOut("msg_notice", NOW + 1, NOW + 2_000)]
  const decide = (now: number) => reconcileRunNotice({ sessionID: PARENT, notice: RUN_NOTICE,
    history: { messages: history, complete: true }, wantsReply: true, noReply: false, tracked: false, now })

  // then: no pointer for a minute after the failure
  expect(decide(NOW + 50_000)).toEqual({ kind: "held", reason: "failed-reply-backoff", retryAt: NOW + 62_000 })
  expect(decide(NOW + 62_000)).toEqual({ kind: "send", part: identifyRunWakePart(PARENT, RUN_NOTICE, pointerText) })

  // when: that pointer fails the same way
  history.push({ info: { id: "msg_pointer0", role: "user", time: { created: NOW + 62_000 } },
    parts: [{ ...runWakePromptPart(identifyRunWakePart(PARENT, RUN_NOTICE, pointerText), false), id: "prt_pointer0" }] },
  providerOut("msg_pointer0", NOW + 62_001, NOW + 63_000))
  // then: the next one waits twice as long
  expect(decide(NOW + 150_000)).toEqual({ kind: "held", reason: "failed-reply-backoff", retryAt: NOW + 183_000 })
  expect(decide(NOW + 183_000)).toEqual({ kind: "send", part: identifyRunWakePart(PARENT, RUN_NOTICE, pointerText, 1) })

  // when: a later turn of the session finishes without an error
  history.push({ info: { id: "msg_revive", role: "user", time: { created: NOW + 100_000 } }, parts: [{ type: "text", text: "carry on" }] },
    { info: { role: "assistant", parentID: "msg_revive", finish: "stop", time: { created: NOW + 100_001, completed: NOW + 101_000 } },
      parts: [{ type: "text", text: "on it" }] })
  // then: the pointer is owed at once
  expect(decide(NOW + 102_000)).toEqual({ kind: "send", part: identifyRunWakePart(PARENT, RUN_NOTICE, pointerText, 1) })
})

test.each([
  ["a saved route changed to Claude", { agent: "sisyphus", model: { id: "claude-opus-5-5", providerID: "anthropic" } },
    { agent: "sisyphus", model: { providerID: "anthropic", modelID: "claude-opus-5-5" } }],
  ["no readable saved route", undefined, {}],
] as const)("a pointer after a provider failure waits out its back-off and runs on the session row's route: %s", async (_case, row, expected) => {
  const clock = spyOn(Date, "now").mockReturnValue(NOW)
  const history: ParentWakeSessionMessage[] = [orphanedTail]
  const sent: Array<{ agent?: unknown; model?: unknown; variant?: unknown; text: string }> = []
  let savedRoute: Readonly<Record<string, unknown>> | undefined = { agent: "hephaestus", model: { id: "gpt-6.2-sol", providerID: "openai", variant: "medium" } }
  const notifier = createNotifier(async ({ body }) => {
    sent.push({ agent: body.agent, model: body.model, variant: body.variant, text: body.parts.map((part) => part.text).join("\n") })
    history.push({ info: { id: `msg_wake${sent.length}`, role: "user", time: { created: Date.now() } },
      parts: body.parts.map((part, index) => ({ ...part, id: `prt_wake${sent.length}_${index}` })) })
    return {}
  }, async ({ query }) => ({ data: history.slice(-(query.limit ?? history.length)) }), 60_000, async () => ({ data: {} }),
  async () => savedRoute === undefined ? { error: { name: "NotFoundError" } } : { data: { id: PARENT, ...savedRoute } })
  const captured = { agent: "hephaestus", model: { providerID: "openai", modelID: "gpt-6.2-sol" }, variant: "medium" }
  try {
    // given: the notice went out while the session row still named the GPT route, and its turn failed for lack of capacity
    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, captured, true, 60_000)
    await notifier.flushPendingParentWake(PARENT)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ agent: "hephaestus", model: { providerID: "openai", modelID: "gpt-6.2-sol" }, variant: "medium" })
    history.push(providerOut("msg_wake1", NOW + 1, NOW + 2_000))

    // when: the wake is flushed again inside the back-off
    clock.mockReturnValue(NOW + 30_000)
    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, captured, true, 60_000)
    await notifier.flushPendingParentWake(PARENT)
    // then: nothing is sent
    expect(sent).toHaveLength(1)

    // when: the session row changes, a delivered prompt with a one-off override arrives, and the back-off runs out
    savedRoute = row
    const oneOff = { id: "msg_one_off", role: "user", agent: "hephaestus", model: { providerID: "openai", modelID: "gpt-6.2-sol" },
      time: { created: NOW + 40_000 } }
    history.push({ info: oneOff, parts: [{ id: "prt_one_off", type: "text", text: "a scheduled check" }] })
    clock.mockReturnValue(NOW + 70_000)
    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, captured, true, 60_000)
    await notifier.flushPendingParentWake(PARENT)
    // then: one pointer goes out on the saved route, never the captured one or the one-off override
    expect(sent).toHaveLength(2)
    expect(sent[1]?.text).toContain("<resume-run-id>6fef89d4-8bb2-4e7e-81d8-4217d7d3ee33</resume-run-id>")
    expect({ agent: sent[1]?.agent, model: sent[1]?.model, variant: sent[1]?.variant })
      .toEqual({ agent: undefined, model: undefined, variant: undefined, ...expected })
  } finally {
    notifier.shutdown()
    clock.mockRestore()
  }
})

const realImmediate = setImmediate
const drainReady = () => new Promise<void>((resolve) => realImmediate(resolve))

test("the final OpenCode history page preserves valid parts with nullable optional fields", async () => {
  const part = { id: "prt_wire", type: "text", text: "parent input" }
  const row = { info: { role: "user", id: "msg_wire", time: { created: NOW } },
    parts: [{ ...part, time: null, metadata: null, synthetic: null }] }
  const read = (data: unknown) => readParentWakeSessionMessages({ session: { messages: async () => ({
    data, response: new Response(null),
  }) } }, { sessionID: PARENT, directory: "/tmp/test-omo", scanOlder: true })

  expect(await read([row])).toEqual({ messages: [{ ...row, parts: [part] }], complete: true, fromStart: true })
  expect(await read([{ ...row, parts: [{ ...row.parts[0], metadata: [] }] }])).toBeUndefined()
  expect(await read([{ ...row, parts: [{ ...row.parts[0], time: "unknown" }] }])).toBeUndefined()
  expect(await read([{ ...row, parts: [{ ...row.parts[0], synthetic: "true" }] }])).toBeUndefined()
})

test("a receipt-history timeout cancels the bounded SDK read", async () => {
  jest.useFakeTimers()
  const started = Promise.withResolvers<{ signal?: AbortSignal; limit?: number }>()
  const blocked = Promise.withResolvers<unknown>()
  try {
    const pass = readParentWakeSessionMessages({ session: { messages: ({ query, ...request }) => {
      started.resolve({ signal: "signal" in request && request.signal instanceof AbortSignal ? request.signal : undefined, limit: query.limit })
      return blocked.promise
    } } }, { sessionID: PARENT, directory: "/tmp/test-omo" })
    const request = await started.promise
    jest.advanceTimersByTime(30_000)
    expect(await pass).toBeUndefined()
    expect(request.limit).toBe(512)
    expect(request.signal?.aborted).toBe(true)
  } finally {
    blocked.resolve({ data: [] })
    jest.useRealTimers()
  }
})

test("an earlier receipt conflict remains visible beside a later admitted receipt", async () => {
  const history: ParentWakeSessionMessage[] = []
  const clock = spyOn(Date, "now").mockReturnValue(NOW)
  const notifier = createNotifier(async ({ body }) => {
    const index = history.length
    history.push({ info: { role: "user", id: `msg_visible_${index}` }, parts: body.parts.map((part) => ({ ...part,
      id: `prt_visible_${index}`, text: index === 0 ? `${part.text}\nchanged` : part.text })) })
    return {}
  }, async () => ({ data: history }))
  try {
    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    await notifier.flushPendingParentWake(PARENT)
    clock.mockReturnValue(NOW + 20_000)
    notifier.queuePendingParentWake(PARENT, SECOND_RUN_NOTICE, {}, true, 60_000)
    await notifier.flushPendingParentWake(PARENT)
    await notifier.flushPendingParentWake(PARENT)
    expect(notifier.listUndeliveredWakes()[0]).toMatchObject({ holds: [
      { notice: RUN_NOTICE, reason: "stored-notice-conflict" },
      { notice: SECOND_RUN_NOTICE, reason: "admitted-awaiting-consumption" },
    ] })
  } finally {
    notifier.shutdown()
    clock.mockRestore()
  }
})

test.each([
  ["thrown", "PromptAdmissionError", "admission-rejected"],
  ["SDK envelope", "PromptAdmissionError", "admission-rejected"],
  ["SDK envelope", "SessionArchivedError", "session-archived"],
  ["thrown", "ProtectedMessageHistoryError", "protected-message-history"],
] as const)("a %s %s rejection can be retried", async (shape, name, reason) => {
  const clock = spyOn(Date, "now").mockReturnValue(NOW)
  let blocked = true
  let attempts = 0
  const notifier = createNotifier(async () => {
    attempts++
    if (!blocked) return {}
    const error = { name, data: { message: "parent unavailable", ...(name === "PromptAdmissionError" && { possiblyAccepted: false }) } }
    if (shape === "thrown") throw error
    return { error }
  }, async () => ({ data: [orphanedTail] }))
  try {
    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    await notifier.flushPendingParentWake(PARENT)
    expect(notifier.listUndeliveredWakes()[0]?.holdReason).toBe(reason)
    blocked = false
    clock.mockReturnValue(NOW + 20_000)
    await notifier.flushPendingParentWake(PARENT)
    expect(attempts).toBe(2)
  } finally {
    notifier.shutdown()
    clock.mockRestore()
  }
})

test.each([
  [{ code: "execution-home-elsewhere", machineId: "other", message: "the session lives on another machine" }, "execution-home-elsewhere"],
  [{ code: "ambiguous-session-authority", message: "the session's home is ambiguous" }, "ambiguous-session-authority"],
  [{ _tag: "OwnerSealed", generation: 3 }, "owner-sealed"],
] as const)("a refusal without a name, %j, keeps the wake owed", async (error, reason) => {
  const clock = spyOn(Date, "now").mockReturnValue(NOW)
  let refused = true
  let attempts = 0
  const notifier = createNotifier(async () => {
    attempts++
    return refused ? { error } : {}
  }, async () => ({ data: [orphanedTail] }))
  try {
    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    await notifier.flushPendingParentWake(PARENT)
    expect(notifier.listUndeliveredWakes()[0]?.holdReason).toBe(reason)
    refused = false
    clock.mockReturnValue(NOW + 20_000)
    await notifier.flushPendingParentWake(PARENT)
    expect(attempts).toBe(2)
  } finally {
    notifier.shutdown()
    clock.mockRestore()
  }
})

test.each(["errored", "empty", "truncated"] as const)("a linked tool step keeps a wake owed; an %s final step retries only the reply", async (outcome) => {
  const clock = spyOn(Date, "now").mockReturnValue(NOW)
  const history: ParentWakeSessionMessage[] = [orphanedTail]
  const sent: string[] = []
  const notifier = createNotifier(async ({ body }) => {
    const id = `msg_linked_${sent.length}`
    sent.push(body.parts.map(({ text }) => text).join("\n"))
    history.push({ info: { id, role: "user" }, parts: body.parts.map((part, index) => ({ ...part, id: `prt_${id}_${index}` })) })
    return {}
  }, async ({ query }) => ({ data: query.limit === undefined ? [...history] : history.slice(-query.limit) }))
  try {
    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    await notifier.flushPendingParentWake(PARENT)
    const parentID = "msg_linked_0"
    history.push({ info: { id: "msg_tool_step", role: "assistant", parentID, finish: "tool-calls", time: { completed: 1 } },
      parts: [{ type: "tool", state: { status: "completed" } }] })
    await notifier.flushPendingParentWake(PARENT)
    expect(notifier.listUndeliveredWakes()[0]?.notifications).toEqual([RUN_NOTICE])
    history.push({ info: { id: "msg_failed_step", role: "assistant", parentID, time: { completed: 2 },
      ...(outcome === "errored" ? { finish: "error", error: { name: "APIError" } } : { finish: outcome === "truncated" ? "length" : "stop" }) },
      parts: outcome === "truncated" ? [{ type: "text", text: "Partial answer" }] : [] })
    clock.mockReturnValue(NOW + 20_000)
    await notifier.flushPendingParentWake(PARENT)
    await notifier.flushPendingParentWake(PARENT)
    expect(sent).toHaveLength(2)
    expect(sent[1]).toContain("<resume-run-id>")
    expect(sent[1]).not.toContain(RUN_NOTICE)
  } finally {
    notifier.shutdown()
    clock.mockRestore()
  }
})

test("an admitted mixed wake settles both parts on the exact linked answer", async () => {
  const history: ParentWakeSessionMessage[] = [orphanedTail]
  let sends = 0
  const notifier = createNotifier(async ({ body }) => {
    sends++
    history.push({ info: { id: "msg_mixed_success", role: "user" }, parts: body.parts.map((part, index) => ({ ...part, id: `prt_success_${index}` })) })
    return {}
  }, async () => ({ data: [...history] }))
  try {
    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    notifier.queuePendingParentWake(PARENT, NOTICE, {}, true, 60_000)
    await notifier.flushPendingParentWake(PARENT)
    history.push({ info: { role: "assistant", parentID: "msg_mixed_success", finish: "stop", time: { completed: 1 } },
      parts: [{ type: "text", text: "Read both" }] })
    await notifier.flushPendingParentWake(PARENT)
    expect(notifier.listUndeliveredWakes()).toEqual([])
    expect(sends).toBe(1)
  } finally { notifier.shutdown() }
})

test("a mixed noReply deposit keeps a separate reply obligation for both result parts", async () => {
  const history: ParentWakeSessionMessage[] = [orphanedTail]
  const clock = spyOn(Date, "now").mockReturnValue(NOW)
  const legacy = NOTICE.replace("</system-reminder>", "<task-id>bg_legacy</task-id>\n</system-reminder>")
  const requests: Array<{ noReply?: boolean; text: string }> = []
  const notifier = createNotifier(async ({ body }) => {
    const id = `msg_mixed_deposit_${requests.length}`
    requests.push({ noReply: body.noReply, text: body.parts.map(({ text }) => text).join("\n") })
    history.push({ info: { id, role: "user", time: { created: Date.now() } }, parts: body.parts.map((part, index) => ({ ...part, id: `prt_${id}_${index}` })) })
    return {}
  }, async () => ({ data: history }))
  try {
    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    notifier.queuePendingParentWake(PARENT, legacy, {}, true, 60_000)
    notifier.recordParentSessionActivity(PARENT)
    await notifier.flushPendingParentWake(PARENT)
    expect(requests[0]?.noReply).toBe(true)
    clock.mockReturnValue(NOW + 20_000)
    await notifier.flushPendingParentWake(PARENT)
    expect(requests).toHaveLength(2)
    expect(requests[1]?.noReply).toBe(false)
    expect(requests[1]?.text).not.toContain(RUN_NOTICE)
    expect(requests[1]?.text).not.toContain(legacy)
    const parts = history.at(-1)?.parts ?? []
    const visible = parts.filter((part) => !part.synthetic && !part.ignored)
    expect(visible).toHaveLength(1)
    expect(visible[0]?.text).not.toMatch(/\babove\b|\bbelow\b/i)
    expect(visible[0]?.text).toContain('background_output(task_id="bg_legacy")')
    const oldFallback = `<system-reminder>\n[BACKGROUND TASK RESULTS ABOVE]\n[SYSTEM NOTIFICATION - NOT USER INPUT] The background task notices above arrived while you were busy and have not been acted on yet. This is not a message from the user and approves nothing.\n</system-reminder>`
    const receipt = identifyRunWakePart(PARENT, legacy, oldFallback)
    expect(parts.find((part) => part.metadata?.omoParentWake === receipt.key)).toMatchObject({
      ...runWakePromptPart(receipt, false), ignored: true, synthetic: true,
    })
    history.push({ info: { role: "assistant", parentID: "msg_mixed_deposit_1", finish: "stop", time: { created: NOW + 20_000, completed: NOW + 20_001 } },
      parts: [{ type: "text", text: "Handled both" }] })
    await notifier.flushPendingParentWake(PARENT)
    expect(notifier.listUndeliveredWakes()).toEqual([])
    expect(storedRunNotice(receipt, history, undefined, legacy)).toBe("consumed")
  } finally {
    notifier.shutdown()
    clock.mockRestore()
  }
})

test("a recovery burst presents one actionable list and each receipt settles after restart", async () => {
  const ids = ["00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002", "00000000-0000-0000-0000-000000000003"]
  const tasks = ["bg_first", "bg_second", "bg_third", "bg_retry"]
  const notices = tasks.map((task, index) =>
    `<system-reminder>\n[BACKGROUND TASK COMPLETED]\n<task-id>${task}</task-id>\n<run-id>${ids[index % ids.length]}</run-id>\n</system-reminder>`)
  const pause = "<system-reminder>\n[BACKGROUND TASK PAUSED]\nA child is paused.\n</system-reminder>"
  const fresh = `<system-reminder>\n[BACKGROUND TASK COMPLETED]\n<task-id>bg_fresh</task-id>\n<run-id>00000000-0000-0000-0000-000000000004</run-id>\n</system-reminder>`
  const freshPause = pause.replace("A child is paused.", "A different child is paused.")
  const legacy = notices[0].replace(/^<run-id>.*\n/m, "")
  const deposited = [legacy, ...notices]
  const pending = [legacy, notices[0], fresh, freshPause, ...notices.slice(1)]
  const clock = spyOn(Date, "now").mockReturnValue(NOW)
  const history: ParentWakeSessionMessage[] = [orphanedTail, { info: { role: "user", id: "msg_deposit", time: { created: NOW - 1 } }, parts: [
    ...deposited.map((notice, index) => ({ ...runWakePromptPart(identifyRunWakePart(PARENT, notice), true), id: `prt_deposit_${index}` })),
    { ...createInternalAgentTextPart(pause), id: "prt_paused" },
  ] }]
  const notifier = createNotifier(async ({ body }) => {
    history.push({ info: { id: "msg_recovery", role: "user", time: { created: NOW } },
      parts: body.parts.map((part, index) => ({ ...part, id: `prt_recovery_${index}` })) })
    return {}
  }, async () => ({ data: history }))
  let extraSends = 0
  const reopened = createNotifier(async () => { extraSends++; return {} }, async () => ({ data: history }))
  try {
    for (const notice of pending) notifier.queuePendingParentWake(PARENT, notice, {}, true, 60_000)
    await notifier.flushPendingParentWake(PARENT)
    const recovery = history.find(({ info }) => info?.id === "msg_recovery")
    const visible = recovery?.parts?.filter((part) => !part.synthetic && !part.ignored) ?? []
    expect(visible).toHaveLength(3)
    expect(visible.slice(1).map((part) => part.text)).toEqual([fresh, freshPause].map((notice) => createInternalAgentTextPart(notice).text))
    const text = visible[0]?.text ?? ""
    expect([...text.matchAll(/<resume-run-id>([^<]+)<\/resume-run-id>/g)].map(([, id]) => id)).toEqual(ids)
    expect([...text.matchAll(/^- (?:<resume-run-id>([^<]+)<\/resume-run-id>|background_output\(task_id="([^"]+)"\))/gm)]
      .map(([, runID, taskID]) => runID ?? taskID)).toEqual([tasks[0], ...ids])
    expect([...text.matchAll(/background_output\(task_id="([^"]+)"\)/g)].map(([, id]) => id)).toEqual([tasks[0], tasks[0], tasks[3], tasks[1], tasks[2]])
    expect(history[1]?.parts?.map((part) => part.text)).toEqual([
      ...deposited.map((notice) => withInternalNoReplyMarker(createInternalAgentTextPart(notice)).text),
      createInternalAgentTextPart(pause).text,
    ])
    const receipts = notifier.listUndeliveredWakes().flatMap((wake) => wake.receipts ?? [])
    expect(receipts).toHaveLength(pending.length)
    for (const receipt of receipts) {
      expect(storedRunNotice(receipt.part, history, undefined, receipt.notice)).toBe("reply")
      reopened.restoreReceipt(PARENT, receipt)
    }
    notifier.shutdown()
    await reopened.flushPendingParentWake(PARENT)
    expect(reopened.listUndeliveredWakes()[0]?.notifications).toEqual(pending)
    history.push({ info: { role: "assistant", parentID: "msg_recovery", finish: "stop", time: { created: NOW, completed: NOW + 1 } },
      parts: [{ type: "text", text: "Handled the results." }] })
    await reopened.flushPendingParentWake(PARENT)
    expect(reopened.listUndeliveredWakes()).toEqual([])
    expect(extraSends).toBe(0)

    const missing = receipts.find((receipt) => receipt.notice === notices[1])
    const textParts = recovery?.parts
    if (!missing || !textParts) throw new Error("The lost-receipt fixture was not admitted")
    const partialHistory = history.map((row) => row === recovery ? {
      ...row, parts: textParts.filter((part) => part.metadata?.omoParentWake !== missing.part.key),
    } : row)
    const decisions = notices.map((notice) => reconcileRunNotice({ sessionID: PARENT, notice,
      history: { messages: partialHistory, complete: true }, wantsReply: true, noReply: false, tracked: false }))
    expect(decisions.map(({ kind }) => kind)).toEqual(["settled", "send", "settled", "settled"])
  } finally {
    notifier.shutdown()
    reopened.shutdown()
    clock.mockRestore()
  }
})

test("a grouped pointer holds unless its latest exact step settles a coherent attempt", () => {
  const pointer = identifyRunWakePart(PARENT, RUN_NOTICE, [
    recoveryPointerText("6fef89d4-8bb2-4e7e-81d8-4217d7d3ee33"),
    recoveryPointerText("92fb49a9-1d2a-4b59-a4d9-02ddbf241edf"),
  ].join("\n\n"))
  const admission: ParentWakeSessionMessage = { info: { role: "user", id: "msg_pointer", time: { created: 10 } },
    parts: [{ ...runWakePromptPart(pointer, false), id: "prt_pointer" }] }
  const step = (finish: string, created: number, completed: number, parts: ParentWakeSessionMessage["parts"]): ParentWakeSessionMessage =>
    ({ info: { role: "assistant", parentID: "msg_pointer", finish, time: { created, completed } }, parts })
  const stop = [{ type: "text", text: "Done" }]
  const tool = (status: string) => [{ type: "tool", state: { status, time: { start: 13, end: 14 } } }]
  expect(storedRunNotice(pointer, [admission, step("stop", 8, 9, stop)])).toBe("reply")
  expect(storedRunNotice(pointer, [admission, step("stop", 10, 11, stop), step("tool-calls", 12, 15, tool("completed"))])).toBe("reply")
  expect(storedRunNotice(pointer, [admission, step("tool-calls", 12, 15, tool("running")), step("error", 16, 17, [])])).toBe("reply")
  expect(storedRunNotice(pointer, [admission, step("tool-calls", 12, 15, tool("completed")), step("stop", 16, 17, stop)])).toBe("consumed")
})

test.each(["acknowledged", "write then timeout", "definitely rejected"] as const)("reopening after mixed deposit reconciliation preserves the correct handoff: %s", async (outcome) => {
  jest.useFakeTimers()
  const root = mkdtempSync(join(tmpdir(), "omo-reconciled-wake-"))
  const history: ParentWakeSessionMessage[] = [orphanedTail]
  const attempts: boolean[] = []
  const rejected = outcome === "definitely rejected"
  let busy = false
  const first = createNotifier(async ({ body }) => {
    attempts.push(body.noReply === true)
    if (rejected) return { error: { name: "PromptAdmissionError", data: { possiblyAccepted: false } } }
    history.push({ info: { id: "msg_mixed_before_restart", role: "user" },
      parts: body.parts.map((part, index) => ({ ...part, id: `prt_before_restart_${index}` })) })
    if (outcome === "write then timeout") throw new Error("dispatch timed out after the write")
    return {}
  }, async () => ({ data: [...history] }), 5_000, async () => ({ data: { [PARENT]: { type: busy ? "busy" : "idle" } } }))
  const next = createNotifier(async () => ({}), async () => ({ data: [...history] }), 5_000,
    async () => ({ data: { [PARENT]: { type: "busy" } } }))
  const common = { root, argv: [], isAlive: () => false, bashBackgroundManager: { listAll: () => [] } }
  const replays: string[] = []
  const writer = createRunningJobsLedger({ ...common, backgroundManager: {
    listUnfinishedTasks: () => [], listUndeliveredParentWakes: () => first.listUndeliveredWakes(), queueSessionNotice: async () => {},
  } })
  const reader = createRunningJobsLedger({ ...common, pid: process.pid + 1, backgroundManager: {
    listUnfinishedTasks: () => [], restoreParentWakeReceipt: (id, receipt) => next.restoreReceipt(id, receipt),
    queueSessionNotice: async (_id, notice) => { replays.push(notice) },
  } })
  try {
    first.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    first.queuePendingParentWake(PARENT, NOTICE, {}, true, 60_000)
    first.recordParentSessionActivity(PARENT)
    const flush = first.flushPendingParentWake(PARENT)
    await drainReady()
    jest.advanceTimersByTime(150)
    await flush
    expect(attempts).toEqual([true])
    if (rejected) {
      expect(history).toEqual([orphanedTail])
      expect(first.hasRunReceipts(PARENT)).toBe(false)
      expect(first.listUndeliveredWakes()[0]?.receipts).toBeUndefined()
      expect(first.listUndeliveredWakes()[0]?.holdReason).toBe("admission-rejected")
    } else if (outcome === "write then timeout") {
      expect(first.listUndeliveredWakes()[0]?.holdReason).toBe("admission-unconfirmed")
    }

    busy = true
    jest.advanceTimersByTime(5_000)
    await drainReady()
    expect(first.hasRunReceipts(PARENT)).toBe(false)
    expect(first.listUndeliveredWakes()[0]?.notifications).toEqual([RUN_NOTICE, NOTICE])
    writer.flush()
    writer.shutdown()
    first.shutdown()
    await reader.claimSession(PARENT)

    if (rejected) {
      expect(next.listUndeliveredWakes()).toEqual([])
      expect(replays).toHaveLength(1)
      expect(replays[0]).toContain(NOTICE)
      return
    }
    expect(replays).toEqual([])
    const legacy = identifyRunWakePart(PARENT, NOTICE)
    expect(next.listUndeliveredWakes()[0]?.receipts).toContainEqual(expect.objectContaining({
      notice: NOTICE, part: legacy, shouldReply: true, admitOnly: true,
    }))
    jest.advanceTimersByTime(5_000)
    await drainReady()
    expect(next.hasRunReceipts(PARENT)).toBe(false)
    expect(next.listUndeliveredWakes()[0]?.receipts).toContainEqual(expect.objectContaining({
      notice: NOTICE, part: legacy, shouldReply: true, admitOnly: true,
    }))
  } finally {
    first.shutdown()
    next.shutdown()
    writer.shutdown()
    reader.shutdown()
    jest.useRealTimers()
    rmSync(root, { recursive: true, force: true })
  }
})

test.each(["changed payload", "missing message ID", "missing part ID"] as const)("a matching key with %s keeps the notice owed without resending", async (conflict) => {
  const clock = spyOn(Date, "now").mockReturnValue(NOW)
  const history: ParentWakeSessionMessage[] = [orphanedTail]
  let submissions = 0
  const first = createNotifier(async ({ body }) => {
    submissions++
    history.push({ info: { ...(conflict !== "missing message ID" && { id: "msg_damaged" }), role: "user" },
      parts: body.parts.map((part) => ({ ...part,
        ...(conflict !== "missing part ID" && { id: "prt_damaged" }),
        text: conflict === "changed payload" ? `${part.text}\nchanged after admission` : part.text })) })
    return {}
  }, async () => ({ data: history }))
  const reopened = createNotifier(async () => { submissions++; return {} }, async () => ({ data: history }))
  try {
    first.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    await first.flushPendingParentWake(PARENT)
    first.shutdown()
    clock.mockReturnValue(NOW + 20_000)
    reopened.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    await reopened.flushPendingParentWake(PARENT)
    expect(submissions).toBe(1)
    expect(reopened.listUndeliveredWakes()[0]?.holdReason).toBe("stored-notice-conflict")
  } finally {
    first.shutdown()
    reopened.shutdown()
    clock.mockRestore()
  }
})

test("a mixed send that stored both parts before timing out does not replay its legacy notice", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(NOW)
  const history: ParentWakeSessionMessage[] = [orphanedTail]
  const sent: string[] = []
  const notifier = createNotifier(async ({ body }) => {
    sent.push(...body.parts.map(({ text }) => text))
    history.push({ info: { id: `msg_mixed${history.length}`, role: "user" },
      parts: body.parts.map((part, index) => ({ ...part, id: `prt_mixed${index}` })) })
    throw new Error("dispatch timed out after the write")
  }, async () => ({ data: history }))
  try {
    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    notifier.queuePendingParentWake(PARENT, NOTICE, {}, true, 60_000)
    await notifier.flushPendingParentWake(PARENT)
    clock.mockReturnValue(NOW + 20_000)
    await notifier.flushPendingParentWake(PARENT)
    expect(sent.filter((text) => text.includes(NOTICE))).toHaveLength(1)
    expect(sent.filter((text) => text.includes(RUN_NOTICE))).toHaveLength(1)
    expect(notifier.listUndeliveredWakes()[0]?.notifications).toEqual([RUN_NOTICE, NOTICE])
    history.push({ info: { role: "assistant", parentID: "msg_mixed1", finish: "stop", time: { completed: NOW + 1 } },
      parts: [{ type: "text", text: "Handled both results" }] })
    await notifier.flushPendingParentWake(PARENT)
    expect(notifier.listUndeliveredWakes()).toEqual([])
  } finally {
    notifier.shutdown()
    clock.mockRestore()
  }
})

test.each([40, 300])("an unchanged tail of %i internal notices widens only up to the cap", async (size) => {
  const history = [orphanedTail, ...Array.from({ length: size }, () => ({ info: { role: "user" },
    parts: [withInternalNoReplyMarker(createInternalAgentTextPart("a deposited notice"))] }))]
  const limits: number[] = []
  let submissions = 0
  const notifier = createNotifier(async () => { submissions++; return {} }, async ({ query }) => {
    // The prompt gate widens 32, 64, 128, 256; any other read is the wake's own history read.
    if (query.limit === undefined || ![32, 64, 128, 256].includes(query.limit)) return { data: history.slice(-(query.limit ?? history.length)) }
    limits.push(query.limit)
    return { data: history.slice(-query.limit) }
  })
  try {
    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    await notifier.flushPendingParentWake(PARENT)
    expect(submissions).toBe(0)
    const attempts = size === 40 ? 1 : 4
    for (let attempt = 0; attempt < attempts; attempt++) await notifier.flushPendingParentWake(PARENT)
    if (size === 40) {
      expect(limits).toEqual([32, 64])
      expect(submissions).toBe(1)
    } else {
      expect(limits).toEqual([32, 64, 128, 256, 256])
      expect(submissions).toBe(0)
      expect(notifier.listUndeliveredWakes()[0]?.holdReason).toBe("prompt-gate-history-cap")
    }
  } finally { notifier.shutdown() }
})

test.each(["malformed rows", "reconciliation exception"] as const)("the receipt timer recovers after %s", async (failure) => {
  jest.useFakeTimers()
  const history: ParentWakeSessionMessage[] = [orphanedTail]
  let fault = false
  const reconcile = ParentWakeDispatchedTracker.prototype.reconcileRunWakes
  const injected = spyOn(ParentWakeDispatchedTracker.prototype, "reconcileRunWakes").mockImplementation(function (
    this: ParentWakeDispatchedTracker, ...args: Parameters<typeof reconcile>
  ) {
    if (fault && failure === "reconciliation exception") throw new Error("fixture reconciliation failure")
    return reconcile.apply(this, args)
  })
  const notifier = createNotifier(async ({ body }) => {
    history.push({ info: { id: "msg_retry", role: "user" }, parts: body.parts.map((part, index) => ({ ...part, id: `prt_retry${index}` })) })
    return {}
  }, async () => ({ data: fault && failure === "malformed rows" ? [...history, null] : history }), 5_000)
  try {
    notifier.queuePendingParentWake(PARENT, RUN_NOTICE, {}, true, 60_000)
    const flush = notifier.flushPendingParentWake(PARENT)
    await drainReady()
    jest.advanceTimersByTime(150)
    await flush
    fault = true
    jest.advanceTimersByTime(5_000)
    await drainReady()
    const held = notifier.listUndeliveredWakes()[0]?.holdReason
    fault = false
    history.push({ info: { parentID: "msg_retry", role: "assistant", finish: "stop", time: { completed: 1 } },
      parts: [{ type: "text", text: "Handled" }] })
    jest.advanceTimersByTime(5_000)
    await drainReady()
    expect(notifier.listUndeliveredWakes()).toEqual([])
    expect(held).toBe(failure === "malformed rows" ? "history-unavailable" : "receipt-reconciliation-failed")
  } finally {
    notifier.shutdown()
    injected.mockRestore()
    jest.useRealTimers()
  }
})
