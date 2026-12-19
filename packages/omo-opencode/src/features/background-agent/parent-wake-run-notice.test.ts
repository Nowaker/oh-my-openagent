import { expect, test } from "bun:test"
import { identifyRunWakePart, recoveryPointerText, runWakePromptPart } from "./parent-wake-run-notice"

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
