/**
 * Which stored parts are notices about background work, and which only look like one.
 *
 * The same file, byte for byte, in three repositories, and each tests its own reader against it: Vibeterm
 * (`_lib/background-notice/cases.ts`, where a change starts), OpenCode's fork
 * (`packages/opencode/test/session/background-notice-cases.ts`) and OMO's (`packages/utils/src/background-notice-cases.ts`).
 * The hash beside each test changes with it.
 *
 * `own`: OMO sent it, with the whole head in the part's mark. `delivered`: Vibeterm's inbox did, with a record bound to
 * the text. `none`: nothing proves it, so it is somebody's own text.
 */
export interface NoticeCase {
  readonly name: string
  readonly is: "own" | "delivered" | "none"
  readonly noReply?: true
  readonly part: { readonly type: "text"; readonly text?: string; readonly metadata?: Record<string, unknown> }
}

const head = (...lines: string[]) => ["[vibeterm_metadata]", ...lines, "[/vibeterm_metadata]"].join("\n")
const BODY = "\n\n---\n\ndone"
const crlf = (text: string) => text.replaceAll("\n", "\r\n")

const TASK = head("call: background_task", "status: completed", "id: bg_1", "run: 1", "all_done: true", "note: a report")
const TASK_SHOWN = head("call: background_task", "status: completed", "id: bg_1", "note: a report")
const LIST = head("call: background_reminder", "status: not acted on yet", "run: 1 2", "tasks:", "- id: bg_1", "  run: 1", "- id: bg_2", "  run: 2")
const LIST_SHOWN = head("call: background_reminder", "status: not acted on yet", "tasks:", "- id: bg_1", "- id: bg_2")

const sent = (text: string | undefined, mark: unknown): NoticeCase["part"] => ({
  type: "text",
  ...(text === undefined ? {} : { text }),
  metadata: { backgroundNotice: mark },
})

const EXIT = head("call: vibeterm_bash_exit", "status: failed, exit code 5", "id: bash_1", "vibeterm: mini", "delivery_id: dlv_1")
const EXIT_SHOWN = head("call: vibeterm_bash_exit", "status: failed, exit code 5", "id: bash_1")
const STOPPED = head("call: vibeterm_bash_stopped", "status: stopped by a signal", "id: bash_1", "continue: kill -CONT 4242")
const TICKET = "profile_override: e00aa110-ef06-49d3-bbdd-15e16bd8fc70"

const entries = (block: string) => block.split(/\r?\n/).flatMap((line) => {
  const at = line.indexOf(": ")
  return at < 0 ? [] : [{ key: line.slice(0, at), value: { kind: "scalar", value: line.slice(at + 2) } }]
})
const delivered = (text: string, block: string, record: Record<string, unknown> = {}, schema = 1): NoticeCase["part"] => ({
  type: "text",
  text,
  metadata: { vibeterm: { schema, provenance: { modelText: text, block, entries: entries(block), ...record } } },
})

const same = (lines: string[]): NoticeCase["part"] => sent(`${head(...lines)}${BODY}`, { head: head(...lines) })

export const NOTICE_CASES: readonly NoticeCase[] = [
  { name: "own, without the lines only OMO reads", is: "own", part: sent(`${TASK_SHOWN}${BODY}`, { head: TASK }) },
  { name: "own, wants no reply", is: "own", noReply: true, part: sent(`${TASK_SHOWN}${BODY}`, { head: TASK, noReply: true }) },
  { name: "own, noReply is no boolean", is: "own", part: sent(`${TASK_SHOWN}${BODY}`, { head: TASK, noReply: "true" }) },
  { name: "own, noReply is a number", is: "own", part: sent(`${TASK_SHOWN}${BODY}`, { head: TASK, noReply: 1 }) },
  { name: "own, nothing but its head", is: "own", noReply: true, part: sent(TASK_SHOWN, { head: TASK, noReply: true }) },
  { name: "own, runs left out of a list too", is: "own", noReply: true, part: sent(`${LIST_SHOWN}${BODY}`, { head: LIST, noReply: true }) },
  { name: "own, a key repeated further down", is: "own", part: same(["call: background_task", "status: failed", "status: completed", "call: vibeterm_prompt_session"]) },
  { name: "own, another head in the body", is: "own", part: sent(`${TASK_SHOWN}\n\n---\n\n${EXIT}`, { head: TASK }) },

  { name: "a text without a mark", is: "none", part: { type: "text", text: `${TASK_SHOWN}${BODY}` } },
  { name: "a mark without a text", is: "none", part: sent(undefined, { head: TASK, noReply: true }) },
  { name: "a mark on another text", is: "none", part: sent("ship it", { head: TASK, noReply: true }) },
  { name: "a field of the text changed", is: "none", part: sent(`${TASK_SHOWN.replace("bg_1", "bg_2")}${BODY}`, { head: TASK, noReply: true }) },
  { name: "a field of the text gone", is: "none", part: sent(`${TASK_SHOWN.replace("\nid: bg_1", "")}${BODY}`, { head: TASK, noReply: true }) },
  { name: "the text shows a line only OMO reads", is: "none", part: sent(`${TASK}${BODY}`, { head: TASK, noReply: true }) },
  { name: "words in front of the head", is: "none", part: sent(`see:\n${TASK_SHOWN}${BODY}`, { head: TASK, noReply: true }) },
  { name: "an empty line in front of the head", is: "none", part: sent(`\n${TASK_SHOWN}${BODY}`, { head: TASK, noReply: true }) },
  { name: "words right behind the head's last tag", is: "none", part: sent(`${TASK_SHOWN} why?`, { head: TASK, noReply: true }) },
  { name: "the text's head is cut off", is: "none", part: sent(TASK_SHOWN.slice(0, -5), { head: TASK, noReply: true }) },
  { name: "the mark's head is cut off", is: "none", part: sent(`${TASK_SHOWN}${BODY}`, { head: TASK.slice(0, -5), noReply: true }) },
  { name: "the mark holds more than a head", is: "none", part: sent(`${TASK_SHOWN}${BODY}`, { head: `${TASK}${BODY}`, noReply: true }) },
  { name: "the mark's head ends with a line break", is: "none", part: sent(`${TASK_SHOWN}${BODY}`, { head: `${TASK}\n`, noReply: true }) },
  { name: "the mark holds no head", is: "none", part: sent(`${TASK_SHOWN}${BODY}`, { head: "h", noReply: true }) },
  { name: "the mark is empty", is: "none", part: sent(`${TASK_SHOWN}${BODY}`, {}) },
  { name: "the mark is a text", is: "none", part: sent(`${TASK_SHOWN}${BODY}`, TASK) },
  { name: "another call", is: "none", part: same(["call: vibeterm_prompt_session", "status: completed"]) },
  { name: "no status", is: "none", part: same(["call: background_task", "id: bg_1"]) },
  { name: "the status in front of the call", is: "none", part: same(["status: completed", "call: background_task"]) },
  { name: "a field between call and status", is: "none", part: same(["call: background_task", "id: bg_1", "status: completed"]) },
  { name: "own, with a profile ticket, which only the inbox writes", is: "none", part: same([TICKET, "call: background_task", "status: completed"]) },
  { name: "own, with CRLF", is: "none", part: sent(crlf(`${TASK_SHOWN}${BODY}`), { head: crlf(TASK), noReply: true }) },

  { name: "delivered, without the lines about the delivery", is: "delivered", part: delivered(`${EXIT_SHOWN}${BODY}`, EXIT) },
  { name: "delivered, every line shown", is: "delivered", part: delivered(`${EXIT}${BODY}`, EXIT) },
  { name: "delivered, nothing but its head", is: "delivered", part: delivered(EXIT_SHOWN, EXIT) },
  { name: "delivered, with a profile ticket", is: "delivered", part: delivered(`${EXIT_SHOWN.replace("\n", `\n${TICKET}\n`)}${BODY}`, EXIT.replace("\n", `\n${TICKET}\n`)) },
  { name: "delivered, for a command that a signal stopped", is: "delivered", part: delivered(STOPPED, STOPPED) },
  { name: "delivered, for a task", is: "delivered", part: delivered(`${TASK_SHOWN}${BODY}`, TASK_SHOWN) },

  { name: "the text changed after the record was written", is: "none", part: delivered(`${EXIT_SHOWN}${BODY}`, EXIT, { modelText: `${EXIT_SHOWN}\n\n---\n\nfailed` }) },
  { name: "the record's block is cut off", is: "none", part: delivered(`${EXIT_SHOWN}${BODY}`, EXIT.slice(0, -5)) },
  { name: "the record's block holds more than a head", is: "none", part: delivered(`${EXIT_SHOWN}${BODY}`, `${EXIT}${BODY}`) },
  { name: "a record of a text without a head", is: "none", part: delivered("ship it", EXIT) },
  { name: "a record of a text whose head is cut off", is: "none", part: delivered(EXIT_SHOWN.slice(0, -5), EXIT) },
  { name: "a record of a text with another head", is: "none", part: delivered(`${EXIT_SHOWN.replace("bash_1", "bash_2")}${BODY}`, EXIT) },
  { name: "a record of a text with its fields in another order", is: "none", part: delivered(`${head("call: vibeterm_bash_exit", "status: failed, exit code 5", "vibeterm: mini", "id: bash_1")}${BODY}`, EXIT) },
  { name: "delivered, another call", is: "none", part: delivered(`${head("call: vibeterm_prompt_session", "status: completed")}${BODY}`, head("call: vibeterm_prompt_session", "status: completed")) },
  { name: "delivered, the form from before", is: "none", part: delivered(`${head("call: vibeterm_bash_exit")}${BODY}`, head("call: vibeterm_bash_exit", "vibeterm: mini")) },
  { name: "delivered, the status further down", is: "none", part: delivered(`${head("call: vibeterm_bash_exit", "id: bash_1", "status: completed")}${BODY}`, head("call: vibeterm_bash_exit", "id: bash_1", "status: completed")) },
  { name: "delivered, with CRLF", is: "none", part: delivered(crlf(`${EXIT_SHOWN}${BODY}`), crlf(EXIT)) },
  { name: "a record of another schema", is: "none", part: delivered(`${EXIT_SHOWN}${BODY}`, EXIT, {}, 2) },
]
