import { expect, test } from "bun:test"
import { formatBackgroundNotice } from "@oh-my-opencode/utils/background-notice"
import { OLD_RESULTS_STATUS, tasksInNotice } from "./background-task-notification-template"
import { isFailureParentWake } from "./parent-wake-dedupe"
import { presentRunWakeParts } from "./parent-wake-recovery-batch"
import {
  identifyRunWakePart, isRunRecoveryPointer, recoveryPointerText, runWakePromptPart, storedNotice, storedRunNotice, terminalRunIDs,
} from "./parent-wake-run-notice"
import { oldResultStanding } from "./old-result-standing"

// The Vibeterm OpenCode fork groups adjacent recovery reminders in a chat request by matching this exact stored text
// and a 64-hex omoParentWake key (packages/opencode/src/session/recovery-pointer-projection.ts). Change both together.
test("a stored recovery pointer keeps the text and receipt key OpenCode groups by", () => {
  const runID = "00000000-0000-0000-0000-000000000002"
  const identity = identifyRunWakePart("ses_contract", "notice", recoveryPointerText(runID))
  const pointer = `<system-reminder>\n[BACKGROUND TASK RESULTS ABOVE]\nA background task notice above still needs your attention.\n<resume-run-id>${runID}</resume-run-id>\n</system-reminder>\n<!-- OMO_INTERNAL_INITIATOR -->`

  const reply = runWakePromptPart(identity, false)
  const noReply = runWakePromptPart(identity, true)

  expect(reply.text).toBe(pointer)
  expect(noReply.text).toBe(`${pointer}\n<!-- OMO_INTERNAL_NOREPLY -->`)
  expect(reply.metadata.omoParentWake).toMatch(/^[0-9a-f]{64}$/)
})

const RUNS = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"] as const
const PARENT = "ses_parent"
/** Another task's result, so that a run it only quotes is never taken for one it reports. */
const quoted = `[vibeterm_metadata]\ncall: background_task\nstatus: failed\nid: bg_9\nrun: ${RUNS[1]}\n[/vibeterm_metadata]`

function taskNotice(status = "completed"): string {
  return formatBackgroundNotice({ call: "background_task", status, from: "subagent",
    fields: [["id", "bg_1"], ["run", RUNS[0]], ["session", "ses_child"], ["task", "Look"]], body: quoted })
}

function stored(notice: string, noReply: boolean) {
  const part = { ...runWakePromptPart(identifyRunWakePart(PARENT, notice), noReply), id: "prt_1" }
  return { part, messages: [{ info: { id: "msg_1", role: "user", time: { created: 1 } }, parts: [part] }] }
}

test("a notice with its facts in a head reports its own runs, whatever its result quotes", () => {
  expect(terminalRunIDs(taskNotice())).toEqual([RUNS[0]])
  expect(tasksInNotice(taskNotice())).toEqual([{ taskId: "bg_1", runId: RUNS[0], sessionId: "ses_child", summary: "Look" }])
  expect(isFailureParentWake({ shouldReply: true, notifications: [taskNotice()] })).toBe(false)
  expect(isFailureParentWake({ shouldReply: true, notifications: [taskNotice("1 completed, 1 failed")] })).toBe(true)
})

test("is stored without its run ID or a marker in the text, and found again by its key", () => {
  const notice = taskNotice()
  const { part, messages } = stored(notice, true)
  expect(part.text).not.toMatch(new RegExp(`^run: ${RUNS[0]}$`, "m"))
  expect(part.text).not.toContain("<!--")
  expect(storedNotice(part)).toBe(notice)
  expect(storedRunNotice(identifyRunWakePart(PARENT, notice), messages)).toBe("no-reply")
  expect(storedRunNotice(identifyRunWakePart(PARENT, notice), stored(notice, false).messages)).toBe("reply")
  expect(storedRunNotice(identifyRunWakePart(PARENT, taskNotice("failed")), messages)).toBe("absent")
  expect(oldResultStanding(PARENT, RUNS[0], { messages, complete: true }, notice)).toBe("visible")
})

test("conflicts with a stored notice whose head differs only in the lines its text leaves out", () => {
  const notice = taskNotice()
  const { part } = stored(notice, false)
  const other = runWakePromptPart(identifyRunWakePart(PARENT, notice.replace(`run: ${RUNS[0]}`, `run: ${RUNS[1]}`)), false)
  const messages = [{ info: { id: "msg_1", role: "user", time: { created: 1 } }, parts: [{ ...other, id: "prt_1", metadata: { ...other.metadata, omoParentWake: part.metadata.omoParentWake } }] }]
  const { mark: _mark, ...takenOver } = identifyRunWakePart(PARENT, notice)

  expect(other.text).toBe(part.text)
  expect(storedRunNotice(identifyRunWakePart(PARENT, notice), messages)).toBe("conflicting")
  expect(storedRunNotice(takenOver, messages, undefined, notice)).toBe("conflicting")
})

test("a question that opens with an example of this form counts as the person's own words", () => {
  const notice = taskNotice()
  const displacedBy = (part: object) => {
    const evidence: { displacedToolReply?: boolean } = {}
    storedRunNotice(identifyRunWakePart(PARENT, notice), [...stored(notice, false).messages,
      { info: { id: "msg_a", role: "assistant", parentID: "msg_1", finish: "tool-calls", time: { created: 10, completed: 20 } },
        parts: [{ type: "tool", state: { status: "completed", time: { start: 11, end: 12 } } }] },
      { info: { id: "msg_new", role: "user", time: { created: 25 } }, parts: [{ id: "prt_new", type: "text", ...part }] },
      { info: { id: "msg_b", role: "assistant", parentID: "msg_new", finish: "stop", time: { created: 26, completed: 30 } }, parts: [{ type: "text", text: "Done" }] },
    ], evidence)
    return evidence.displacedToolReply
  }

  expect(displacedBy({ text: `${taskNotice("failed")}\n\nWhat does this mean?` })).toBe(true)
  expect(displacedBy(runWakePromptPart(identifyRunWakePart(PARENT, taskNotice("failed")), false))).toBe(false)
})

test("one reminder names the tasks of a notice in this form", () => {
  const pointer = identifyRunWakePart(PARENT, taskNotice(), recoveryPointerText(RUNS[0]))
  expect(isRunRecoveryPointer(pointer.text)).toBe(true)
  const list = presentRunWakeParts([{ notice: taskNotice(), part: pointer }], false).find((part) => part.ignored !== true)
  expect(list?.text).toContain("bg_1")
  expect(list?.text).not.toContain("bg_9")
})

test("one entry of a list of old results settles every run of its task", () => {
  const list = formatBackgroundNotice({ call: "background_task", status: OLD_RESULTS_STATUS, from: "none",
    fields: [["tasks", [[["id", "bg_1"], ["run", RUNS.join(" ")], ["task", "Look"]]]]] })
  expect(terminalRunIDs(list)).toEqual([...RUNS])
  expect(tasksInNotice(list).map(({ runId }) => runId)).toEqual([...RUNS])
  expect(isFailureParentWake({ shouldReply: true, notifications: [list] })).toBe(false)
})
