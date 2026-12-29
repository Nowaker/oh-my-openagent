import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { isDeliveredNotice, noticeMark, storedNoticeField } from "./background-notice"
import { NOTICE_CASES } from "./background-notice-cases"

// A byte copy of Vibeterm's `_lib/background-notice/cases.ts`. A change starts there and is copied here whole, this hash
// with it.
const CANONICAL = "6a82db105ac71ff18ee6ce1da5b3154e9649ad09df8ba914165cb93a4a9d96bb"

test("background-notice-cases.ts is the canonical copy", () => {
  const bytes = readFileSync(new URL("./background-notice-cases.ts", import.meta.url))
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(CANONICAL)
})

test.each(NOTICE_CASES.map((item) => [item.name, item] as const))("%s", (_name, { is, noReply, part }) => {
  expect([noticeMark(part) !== undefined, isDeliveredNotice(part)]).toEqual([is === "own", is === "delivered"])
  expect(noticeMark(part)?.noReply).toBe(noReply)
  expect(storedNoticeField(part, "call") !== undefined).toBe(is !== "none")
})
