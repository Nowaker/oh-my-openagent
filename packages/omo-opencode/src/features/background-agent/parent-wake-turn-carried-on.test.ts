import { describe, expect, test } from "bun:test"
import { buildBackgroundTaskNotificationText } from "./background-task-notification-template"
import { identifyRunWakePart, recoveryPointerText, runWakePromptPart, storedRunNotice } from "./parent-wake-run-notice"
import { reconcileRunNotice } from "./parent-wake-run-dispatch"
import type { ParentWakeSessionMessage } from "./parent-wake-session-message"

const PARENT = "ses_parent"
const T = 1_700_000_000_000
const RUN = "6fef89d4-8bb2-4e7e-81d8-4217d7d3ee33"
const noticeOf = (runId: string) => buildBackgroundTaskNotificationText({ task: { id: "bg_1", runId, description: "Read", status: "completed" },
  duration: "1s", statusText: "COMPLETED", allComplete: true, remainingCount: 0 })
const NOTICE = noticeOf(RUN)

type Row = ParentWakeSessionMessage
type Parts = NonNullable<Row["parts"]>
const user = (id: string, at: number, parts: Parts = [{ id: `prt_${id}`, type: "text", text: "newer message" }]): Row =>
  ({ info: { id, role: "user", time: { created: T + at } }, parts })
const tool: Parts[number] = { type: "tool", state: { status: "completed" } }
const step = (id: string, parentID: string, from: number, to: number, info: Record<string, unknown> = {}, parts: Parts = [tool]): Row =>
  ({ info: { id, role: "assistant", parentID, finish: "tool-calls", time: { created: T + from, completed: T + to }, ...info }, parts })
const answer = (id: string, parentID: string, from: number, info: Record<string, unknown> = {}): Row =>
  step(id, parentID, from, from + 5, { finish: "stop", ...info }, [{ type: "text", text: "Done" }])
const noticeRow = (text = NOTICE) => user("msg_notice", 0, [{ ...runWakePromptPart(identifyRunWakePart(PARENT, text), false), id: "prt_notice" }])
const compaction = (at: number, auto = true): Row[] => [
  user("msg_compact", at, [{ id: "prt_compact", type: "compaction", auto }]),
  answer("msg_summary", "msg_compact", at + 1, { summary: true }),
]

const decide = (history: readonly Row[], storedBy: number | undefined = T + 1) => reconcileRunNotice({ sessionID: PARENT, notice: NOTICE,
  history: { messages: history, complete: true }, wantsReply: true, noReply: false, tracked: false, storedBy: () => storedBy })

describe("a notice whose turn went on under a newer message", () => {
  const start = [noticeRow(), step("msg_a", "msg_notice", 10, 20), user("msg_new", 15)]
  const stopWithTool = [noticeRow(), step("msg_a", "msg_notice", 10, 20, { finish: "stop" }), user("msg_new", 15)]

  test.each<[string, Row[]]>([
    ["the turn answers the newer message", [...start, answer("msg_b", "msg_new", 21)]],
    ["it takes more steps first", [...start, step("msg_b", "msg_new", 21, 30), answer("msg_c", "msg_new", 31)]],
    ["its steps ended with stop although they made tool calls", [...stopWithTool, step("msg_b", "msg_new", 21, 30, { finish: "stop" }), answer("msg_c", "msg_new", 31)]],
    ["a second message takes over in the same way", [...start, step("msg_b", "msg_new", 21, 30), user("msg_newer", 25), answer("msg_c", "msg_newer", 31)]],
    ["the newer message is itself a notice", [...start.slice(0, 2), user("msg_new", 15, [{ ...runWakePromptPart(identifyRunWakePart(PARENT,
      noticeOf("0c7d2b1e-3c55-4a8f-9d55-0b1f4ee2a9a1")), false), id: "prt_other" }]), answer("msg_b", "msg_new", 21)]],
    ["an automatic compaction lies in between", [...start.slice(0, 2), ...compaction(21), user("msg_continue", 40), answer("msg_b", "msg_continue", 41)]],
  ])("is read when %s", (_name, history) => {
    expect(decide(history)).toEqual({ kind: "settled" })
  })

  const rejected: Parts = [{ type: "tool", state: { status: "error", error: "The user rejected permission to use this specific tool call." } }]
  const dismissed: Parts = [{ type: "tool", state: { status: "error", error: "Error: The user dismissed this question" } }]
  test.each<[string, Row[]]>([
    ["the newer message came after the step", [...start.slice(0, 2), user("msg_new", 25), answer("msg_b", "msg_new", 26)]],
    ["the person stopped the linked step", [noticeRow(), step("msg_a", "msg_notice", 10, 20, { error: { name: "MessageAbortedError" } }), user("msg_new", 15), answer("msg_b", "msg_new", 21)]],
    ["the person stopped the turn later", [...start, step("msg_b", "msg_new", 21, 30, { error: { name: "MessageAbortedError" } }), user("msg_later", 40), answer("msg_c", "msg_later", 41)]],
    ["the person rejected a permission", [noticeRow(), step("msg_a", "msg_notice", 10, 20, {}, rejected), user("msg_new", 15), answer("msg_b", "msg_new", 21)]],
    ["the person dismissed a question", [noticeRow(), step("msg_a", "msg_notice", 10, 20, {}, dismissed), user("msg_new", 15), answer("msg_b", "msg_new", 21)]],
    ["the step is marked as ended by a rejection", [noticeRow(), step("msg_a", "msg_notice", 10, 20, { ended: "reject" }), user("msg_new", 15), answer("msg_b", "msg_new", 21)]],
    ["the turn is still running", [...start, step("msg_b", "msg_new", 21, 30)]],
    ["nothing follows a step that ended with stop although it made a tool call", stopWithTool],
    ["the answer failed", [...start, answer("msg_b", "msg_new", 21, { error: { name: "APIError" } })]],
    ["nothing replied to the notice", [noticeRow(), user("msg_new", 15), answer("msg_b", "msg_new", 21)]],
    ["the person compacted the session", [...start.slice(0, 2), ...compaction(21, false), user("msg_new", 40), answer("msg_b", "msg_new", 41)]],
    ["a later message set off the compaction", [...start.slice(0, 2), user("msg_new", 25), ...compaction(26), user("msg_continue", 40), answer("msg_b", "msg_continue", 41)]],
    ["the compaction failed", [...start.slice(0, 2), user("msg_compact", 21, [{ id: "prt_compact", type: "compaction", auto: true }]),
      answer("msg_summary", "msg_compact", 22, { summary: true, error: { name: "APIError" } }), user("msg_continue", 40), answer("msg_b", "msg_continue", 41)]],
  ])("stays owed when %s", (_name, history) => {
    expect(decide(history).kind).not.toBe("settled")
  })

  describe("that arrived while a step of a running turn ran", () => {
    const running = (info: Record<string, unknown> = {}, parts?: Parts) => [user("msg_ask", -20), step("msg_run", "msg_ask", -10, 5, info, parts), noticeRow(), user("msg_new", 3)]

    test.each<[string, Row[]]>([
      ["the next step answers the newer message", [...running(), answer("msg_b", "msg_new", 6)]],
      ["the turn takes more steps first", [...running(), step("msg_b", "msg_new", 6, 12), answer("msg_c", "msg_new", 13)]],
      ["another message takes over later", [...running(), step("msg_b", "msg_new", 6, 12), user("msg_newer", 9), answer("msg_c", "msg_newer", 13)]],
      ["a compaction follows a step that had it", [...running(), step("msg_b", "msg_new", 6, 12), ...compaction(13), user("msg_continue", 30), answer("msg_c", "msg_continue", 31)]],
    ])("is read when %s", (_name, history) => {
      expect(decide(history)).toEqual({ kind: "settled" })
    })

    test.each<[string, Row[]]>([
      ["the turn is still running", [...running(), step("msg_b", "msg_new", 6, 12)]],
      ["no step followed", running()],
      ["the turn broke off and a later one answered", [...running(), step("msg_b", "msg_new", 6, 12), user("msg_later", 40), answer("msg_c", "msg_later", 41)]],
      ["the step after it failed", [...running(), step("msg_b", "msg_new", 6, 12, { error: { name: "APIError" } }), answer("msg_c", "msg_new", 13)]],
      ["the person stopped the turn after reading it", [...running(), step("msg_b", "msg_new", 6, 12, { ended: "reject" }), answer("msg_c", "msg_new", 13)]],
      ["the answer failed", [...running(), answer("msg_b", "msg_new", 6, { error: { name: "APIError" } })]],
      ["the running step itself broke off", [...running({ error: { name: "MessageAbortedError" } }), answer("msg_b", "msg_new", 6)]],
      ["the turn had already answered", [...running({ finish: "stop" }, [{ type: "text", text: "Done" }]), answer("msg_b", "msg_new", 6)]],
      ["the next step is linked to an older message", [...running(), answer("msg_b", "msg_ask", 6)]],
      ["the next step began before the running one ended", [...running(), answer("msg_b", "msg_new", 4)]],
      ["the next step names a message that came after it", [...running(), answer("msg_b", "msg_later", 6), user("msg_later", 7)]],
      ["a compaction came before any step had it", [...running(), ...compaction(6), user("msg_continue", 30), answer("msg_b", "msg_continue", 31)]],
    ])("stays owed when %s", (_name, history) => {
      expect(decide(history).kind).not.toBe("settled")
    })
  })

  test("a notice that arrived while a step ran is read only when it was stored before that step ended", () => {
    const history = [user("msg_ask", -20), step("msg_run", "msg_ask", -10, 5), noticeRow(), user("msg_new", 3), answer("msg_b", "msg_new", 6)]
    const input = { sessionID: PARENT, notice: NOTICE, history: { messages: history, complete: true }, wantsReply: true, noReply: false, tracked: false }

    expect(reconcileRunNotice({ ...input, storedBy: () => T + 5 })).toEqual({ kind: "settled" })
    expect(reconcileRunNotice({ ...input, storedBy: () => T + 6 }).kind).toBe("held")
    expect(reconcileRunNotice(input).kind).toBe("held")
  })

  test.each<[string, (string | undefined)[], boolean]>([
    ["on one machine", ["here", "here", "here"], true],
    ["by an engine that does not say where", [undefined, undefined, undefined], true],
    ["on another machine than the notice", ["there", "here", "there"], false],
    ["before the session moved", ["there", "there", "here"], false],
  ])("the time a notice was stored by counts only when its steps ran %s", (_name, [running, notice, next], settled) => {
    const on = (row: Row, machineId: string | undefined): Row => ({ ...row, info: { ...row.info, ...(machineId && { vibeterm: { creator: { machineId } } }) } })
    const history = [user("msg_ask", -20), on(step("msg_run", "msg_ask", -10, 5), running), on(noticeRow(), notice), user("msg_new", 3), on(answer("msg_b", "msg_new", 6), next)]

    expect(decide(history).kind === "settled").toBe(settled)
  })

  test("a notice that was sent and not found is not sent again while older messages were not read", () => {
    const { key } = identifyRunWakePart(PARENT, NOTICE)
    const input = { sessionID: PARENT, notice: NOTICE, wantsReply: true, noReply: false, tracked: false }

    expect(reconcileRunNotice({ ...input, history: { messages: [], complete: true, unproven: new Set([key]) } })).toEqual({ kind: "held", reason: "receipt-history-incomplete" })
    expect(reconcileRunNotice({ ...input, history: { messages: [], complete: true, unproven: new Set(["another"]) } }).kind).toBe("send")
  })

  test("a stored notice with changed content stays a conflict", () => {
    const [row, ...rest] = [...start, answer("msg_b", "msg_new", 21)]
    const part = row?.parts?.[0]
    if (!row || !part) throw new Error("fixture row missing")
    expect(decide([{ ...row, parts: [{ ...part, text: "something else" }] }, ...rest])).toEqual({ kind: "held", reason: "stored-notice-conflict" })
  })

  test("a reminder counts in the same way", () => {
    const pointer = identifyRunWakePart(PARENT, NOTICE, recoveryPointerText(RUN))
    const history = [user("msg_notice", 0, [{ ...runWakePromptPart(pointer, false), id: "prt_pointer" }]),
      step("msg_a", "msg_notice", 10, 20, {}, [{ type: "tool", state: { status: "completed", time: { start: T + 11, end: T + 12 } } }]),
      user("msg_new", 15), answer("msg_b", "msg_new", 21)]
    expect(storedRunNotice(pointer, history)).toBe("consumed")
  })
})
