import { expect, test } from "bun:test"
import { recoveryPointerRunID, recoveryPointerText } from "./parent-wake-run-notice"
import { projectRecoveryPointers } from "./project-recovery-pointers"

test("projects one recovery block without changing receipts or fresh results", () => {
  const a = "00000000-0000-0000-0000-000000000001"
  const b = "00000000-0000-0000-0000-000000000002"
  const pointer = (id: string, key: string) => ({ type: "text", text: recoveryPointerText(id), metadata: { omoParentWake: key.repeat(64) } })
  const first = pointer(a, "a")
  const repeat = pointer(a, "b")
  const latest = pointer(b, "c")
  const result = { type: "text", text: `[BACKGROUND TASK COMPLETED]\n<run-id>${b}</run-id>\n<result>new work</result>`, metadata: latest.metadata }
  const human = { type: "text", text: recoveryPointerText(a) }
  const info = { role: "user", sessionID: "setup" }
  const messages = [{ info, parts: [first, repeat] }, { info, parts: [human, latest, result] }]

  const projected = projectRecoveryPointers(messages)

  expect(projected.map(message => message.parts.length)).toEqual([0, 3])
  expect(projected[1]?.parts[0]).toBe(human)
  expect(projected[1]?.parts[2]).toBe(result)
  const combined = projected[1]?.parts[1]?.text ?? ""
  expect(combined.match(/\[BACKGROUND TASK RESULTS ABOVE\]/g)).toHaveLength(1)
  expect([...combined.matchAll(/<resume-run-id>(.*?)<\/resume-run-id>/g)].map(([, id]) => id)).toEqual([a, b])
  expect(messages.map(message => message.parts)).toEqual([[first, repeat], [human, latest, result]])
  expect(latest.text).toBe(recoveryPointerText(b))
  expect(recoveryPointerRunID(combined)).toBeUndefined()
  expect(projected[1]?.parts[1]?.metadata).toBeUndefined()
})

test("does not move an answered pointer into a later pending batch", () => {
  const a = "00000000-0000-0000-0000-000000000001"
  const b = "00000000-0000-0000-0000-000000000002"
  const message = (role: string, text: string, key?: string) => ({
    info: { role, sessionID: "setup" },
    parts: [{ type: "text", text, metadata: key ? { omoParentWake: key.repeat(64) } : undefined }],
  })
  const history = [message("user", recoveryPointerText(a), "a"), message("assistant", "Handled A"),
    message("user", "Unrelated work"), message("assistant", "Done")]
  const pending = [message("user", recoveryPointerText(b), "b"), message("user", recoveryPointerText(b), "c")]
  const projected = projectRecoveryPointers([...history, ...pending])
  expect(projected.slice(0, 4)).toEqual(history)
  expect(projected.slice(4).flatMap(row => row.parts.map(part => part.text))).toEqual([recoveryPointerText(b)])
})
