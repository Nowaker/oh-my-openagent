import { describe, expect, test } from "bun:test"
import { formatBackgroundNotice, noticeWire } from "@oh-my-opencode/utils/background-notice"
import { buildBackgroundTaskNotificationText } from "./background-task-notification-template"
import { NoticeSightings } from "./notice-sightings"
import { KEYED_FALLBACK_POINTER, presentRunWakeParts } from "./parent-wake-recovery-batch"
import { identifyRunWakePart, recoveryPointerText, runWakePromptPart, storedRunNotice, terminalRunIDs } from "./parent-wake-run-notice"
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

const decide = (history: readonly Row[]) => reconcileRunNotice({ sessionID: PARENT, notice: NOTICE, history: { messages: history, complete: true },
  wantsReply: true, noReply: false, tracked: false })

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
    ["it arrived while a step ran and only a newer message was answered", [user("msg_ask", -20), step("msg_run", "msg_ask", -10, 5), noticeRow(), user("msg_new", 3), answer("msg_b", "msg_new", 6)]],
    ["nothing replied to the notice", [noticeRow(), user("msg_new", 15), answer("msg_b", "msg_new", 21)]],
    ["the person compacted the session", [...start.slice(0, 2), ...compaction(21, false), user("msg_new", 40), answer("msg_b", "msg_new", 41)]],
    ["a later message set off the compaction", [...start.slice(0, 2), user("msg_new", 25), ...compaction(26), user("msg_continue", 40), answer("msg_b", "msg_continue", 41)]],
    ["the compaction failed", [...start.slice(0, 2), user("msg_compact", 21, [{ id: "prt_compact", type: "compaction", auto: true }]),
      answer("msg_summary", "msg_compact", 22, { summary: true, error: { name: "APIError" } }), user("msg_continue", 40), answer("msg_b", "msg_continue", 41)]],
  ])("stays owed when %s", (_name, history) => {
    expect(decide(history).kind).not.toBe("settled")
  })

  const LATER = 60_000
  const failure = { error: { name: "APIError" } }
  const running = [user("msg_ask", -20), step("msg_run", "msg_ask", -10, 5), noticeRow(), user("msg_new", 3)]
  /** What a check decides with `later` stored too, after one at `seenAt` found the notice among `before`. */
  const decideAfterLook = (before: readonly Row[], seenAt: number, later: readonly Row[]) => {
    const clock = { now: T + seenAt }
    const sightings = new NoticeSightings(() => clock.now)
    const check = (messages: readonly Row[]) => reconcileRunNotice({ sessionID: PARENT, notice: NOTICE, history: { messages, complete: true },
      wantsReply: true, noReply: true, tracked: false, sightings }).kind
    expect(check(before)).not.toBe("settled")
    clock.now = T + 10 * LATER
    return check([...before, ...later])
  }

  test.each<[string, Row[], Row[]]>([
    ["no step names it and a newer message was answered", running, [answer("msg_b", "msg_new", LATER)]],
    ["the newer message came after its step", start.slice(0, 2), [user("msg_new", LATER), answer("msg_b", "msg_new", LATER + 1)]],
    ["its own reply failed and a later turn answered", [noticeRow(), answer("msg_a", "msg_notice", 10, failure)], [user("msg_new", LATER), answer("msg_b", "msg_new", LATER + 1)]],
    ["the step that was starting when it was found is followed by another", running, [answer("msg_b", "msg_new", 2_020), user("msg_next", LATER), answer("msg_c", "msg_next", LATER + 1)]],
  ])("is read by a later answer when %s", (_name, before, later) => {
    expect(decideAfterLook(before, 20, later)).toBe("settled")
  })

  test.each<[string, Row[]]>([
    ["only the step that was starting just then answered", [answer("msg_b", "msg_new", 2_020)]],
    ["the later answer failed", [answer("msg_b", "msg_new", LATER, failure)]],
    ["the later turn has only made tool calls so far", [step("msg_b", "msg_new", LATER, LATER + 5)]],
    ["the later turn failed after a clean step", [step("msg_b", "msg_new", LATER, LATER + 5), answer("msg_c", "msg_new", LATER + 6, failure)]],
    ["the person compacted the session in between", [...compaction(LATER, false), user("msg_next", LATER + 10), answer("msg_b", "msg_next", LATER + 11)]],
    ["only the summary of a compaction came later", compaction(LATER)],
  ])("is not read by a later answer when %s", (_name, later) => {
    expect(decideAfterLook(running, 20, later)).not.toBe("settled")
  })

  test("a notice a hook held for five seconds stays owed after an answer in between, until the next one", () => {
    // Stamped at 0, stored at 5 s: the step from 2.5 s on never had it, although its row is the later one.
    const held = [user("msg_ask", -20), noticeRow(), user("msg_new", 3), answer("msg_b", "msg_new", 2_500)]
    expect(decideAfterLook(held, 5_500, [])).not.toBe("settled")
    expect(decideAfterLook(held, 5_500, [user("msg_next", LATER), answer("msg_c", "msg_next", LATER + 1)])).toBe("settled")
  })

  test("a notice seen once, removed and stored again after an answer stays owed until a later one", () => {
    const clock = { now: T + 20 }
    const sightings = new NoticeSightings(() => clock.now)
    const check = (messages: readonly Row[], at: number) => {
      clock.now = T + at
      return reconcileRunNotice({ sessionID: PARENT, notice: NOTICE, history: { messages, complete: true },
        wantsReply: true, noReply: true, tracked: false, sightings }).kind
    }
    const [first, again] = ["msg_first", "msg_again"].map((id, index) =>
      user(id, index * LATER, [{ ...runWakePromptPart(identifyRunWakePart(PARENT, NOTICE), false), id: `prt_${id}` }]))
    if (!first || !again) throw new Error("fixture row missing")
    // Stamped at LATER and held in a hook until after the answer.
    const between = [again, user("msg_new", LATER + 3), answer("msg_b", "msg_new", LATER + 2_500)]

    expect(check([first], 20)).not.toBe("settled")
    expect(check(between, LATER + 5_500)).not.toBe("settled")
    expect(check([...between, user("msg_next", 2 * LATER), answer("msg_c", "msg_next", 2 * LATER + 1)], 3 * LATER)).toBe("settled")
  })

  test("a notice that was sent and not found is not sent again while older messages were not read", () => {
    const { key } = identifyRunWakePart(PARENT, NOTICE)
    const input = { sessionID: PARENT, notice: NOTICE, wantsReply: true, noReply: false, tracked: false }

    expect(reconcileRunNotice({ ...input, history: { messages: [], complete: true, unproven: new Set([key]) } })).toEqual({ kind: "held", reason: "receipt-history-incomplete" })
    expect(reconcileRunNotice({ ...input, history: { messages: [], complete: true, unproven: new Set(["another"]) } }).kind).toBe("send")
  })

  test("a hidden reminder counts as read only while its batch's visible list names it", () => {
    const other = noticeOf("0c7d2b1e-3c55-4a8f-9d55-0b1f4ee2a9a1")
    const pointer = identifyRunWakePart(PARENT, NOTICE, recoveryPointerText(RUN))
    const batch = (...notices: string[]) => presentRunWakeParts(notices.map((notice) => ({ notice,
      part: identifyRunWakePart(PARENT, notice, terminalRunIDs(notice).map(recoveryPointerText).join("\n\n")) })), false)
    const stateOf = (parts: ReturnType<typeof batch>) => storedRunNotice(pointer, [user("msg_notice", 0, parts.map((part, index) => ({ ...part, id: `prt_${index}` }))),
      answer("msg_a", "msg_notice", 10)])
    const own = batch(NOTICE), both = batch(NOTICE, other)
    const hidden = own.filter(({ ignored }) => ignored), listOfOther = batch(other).filter(({ ignored }) => !ignored)

    expect(stateOf(own)).toBe("consumed")
    expect(stateOf(both)).toBe("consumed")
    expect(stateOf(hidden)).toBe("conflicting")
    expect(stateOf([...hidden, ...listOfOther])).toBe("conflicting")
  })

  test("a hidden reminder of a notice with a short head counts as read only while the list names its task", () => {
    const short = (id: string) => formatBackgroundNotice({ call: "background_reminder", status: "still running", fields: [["id", id]], from: "none" })
    const pointer = (notice: string) => identifyRunWakePart(PARENT, notice, KEYED_FALLBACK_POINTER)
    const [a, b] = [short("bg_a"), short("bg_b")]
    const batch = presentRunWakeParts([a, b].map((notice) => ({ notice, part: pointer(notice) })), false)
    const stateOf = (notice: string, without = "nothing") => storedRunNotice(pointer(notice), [user("msg_notice", 0, batch.map((part, index) => ({ ...part, id: `prt_${index}`,
      text: part.ignored ? part.text : part.text.split("\n").filter((line) => !line.includes(without)).join("\n") }))), answer("msg_a", "msg_notice", 10)], undefined, notice)

    expect([a, b].map((notice) => stateOf(notice))).toEqual(["consumed", "consumed"])
    expect([a, b].map((notice) => stateOf(notice, '"bg_a"'))).toEqual(["conflicting", "consumed"])
  })

  test("a hidden reminder that names no run counts as read only while the list names its own task", () => {
    const legacy = (task: string) => `<system-reminder>\n[BACKGROUND TASK COMPLETED]\n<task-id>${task}</task-id>\n<summary>Read</summary>\n</system-reminder>`
    const [a, b, other] = [legacy("bg_a"), legacy("bg_b"), "<system-reminder>\n[MONITOR]\nThe build is through.\n</system-reminder>"] as const
    const pointer = (notice: string) => identifyRunWakePart(PARENT, notice, KEYED_FALLBACK_POINTER)
    const batch = presentRunWakeParts([a, b, other].map((notice) => ({ notice, part: pointer(notice) })), false)
    const stateOf = (notice: string, without?: string, told: string | undefined = notice) => storedRunNotice(pointer(notice),
      [user("msg_notice", 0, batch.map((part, index) => ({ ...part, id: `prt_${index}`, text: part.ignored || !without ? part.text
        : part.text.split("\n").filter((line) => !line.includes(without)).join("\n") }))), answer("msg_a", "msg_notice", 10)], undefined, told)

    expect([a, b, other].map((notice) => stateOf(notice))).toEqual(["consumed", "consumed", "consumed"])
    expect([a, b, other].map((notice) => stateOf(notice, '"bg_a"'))).toEqual(["conflicting", "consumed", "consumed"])
    expect([a, b, other].map((notice) => stateOf(notice, "For results without"))).toEqual(["consumed", "consumed", "conflicting"])
    expect(storedRunNotice(pointer(a), [user("msg_notice", 0, batch.map((part, index) => ({ ...part, id: `prt_${index}` })))])).toBe("conflicting")
  })

  test("a list in the short form shows the reminders whose runs, tasks or missing name it has", () => {
    const task = "<system-reminder>\n[BACKGROUND TASK COMPLETED]\n<task-id>bg_a</task-id>\n</system-reminder>"
    const nameless = "<system-reminder>\n[MONITOR]\nThe build is through.\n</system-reminder>"
    const byRun = identifyRunWakePart(PARENT, NOTICE, recoveryPointerText(RUN))
    const list = (...fields: [string, string][]) => {
      const wire = noticeWire(formatBackgroundNotice({ call: "background_reminder", status: "not acted on yet", fields: fields.map(([key, value]) => [key, value, Infinity]), from: "none" }))
      return { type: "text" as const, text: wire?.text ?? "", metadata: { backgroundNotice: wire?.mark } }
    }
    const stateOf = (identity: typeof byRun, notice: string, visible: ReturnType<typeof list>) => storedRunNotice(identity, [user("msg_notice", 0,
      [{ ...runWakePromptPart(identity, false), ignored: true, synthetic: true }, visible].map((part, index) => ({ ...part, id: `prt_${index}` }))),
      answer("msg_a", "msg_notice", 10)], undefined, notice)
    const other = "0c7d2b1e-3c55-4a8f-9d55-0b1f4ee2a9a1"
    const byTask = identifyRunWakePart(PARENT, task, KEYED_FALLBACK_POINTER), unnamed = identifyRunWakePart(PARENT, nameless, KEYED_FALLBACK_POINTER)
    const whole = list(["run", `${other} ${RUN}`], ["tasks", "bg_b bg_a"], ["unnamed", "a result without an ID"])

    expect(whole.text).not.toContain(RUN)
    expect([stateOf(byRun, NOTICE, whole), stateOf(byTask, task, whole), stateOf(unnamed, nameless, whole)]).toEqual(["consumed", "consumed", "consumed"])
    expect(stateOf(byRun, NOTICE, list(["run", other], ["tasks", "bg_b"]))).toBe("conflicting")
    expect(stateOf(byTask, task, list(["tasks", "bg_ab bg_b"]))).toBe("conflicting")
    expect(stateOf(unnamed, nameless, list(["tasks", "bg_a"]))).toBe("conflicting")
    expect(stateOf(byTask, task, { ...whole, text: whole.text.replace("bg_b", "bg_c") })).toBe("conflicting")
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
