/// <reference types="bun-types" />

import { afterEach, expect, setSystemTime, test } from "bun:test"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { ParentReceiptHistory } from "./parent-receipt-history"
import type { PendingParentWake } from "./parent-wake-dedupe"
import { identifyRunWakePart } from "./parent-wake-run-notice"

const HOUR = 60 * 60_000
const PARENT = "ses-parent"
const NOTICE = "<system-reminder>\n[BACKGROUND TASK COMPLETED]\n</system-reminder>"

afterEach(() => {
  setSystemTime()
})

test("#given a far look that a reminder allowed at once #when nobody asks for it in a day #then it is forgotten", async () => {
  // given
  const start = Date.now()
  setSystemTime(start)
  const history = new ParentReceiptHistory(unsafeTestValue({
    dispatchedTracker: { heldReceipts: () => [], firstSentAt: () => undefined },
    sessionInspector: {},
  }))
  const { key } = identifyRunWakePart(PARENT, NOTICE)
  const looks = new Map([[key, { againAt: start + HOUR, waitMs: HOUR }]])
  history["farLooks"].set(PARENT, looks)

  // when
  history.allowLook(PARENT, unsafeTestValue<PendingParentWake>({ notifications: [NOTICE] }))

  // then
  expect(looks.get(key)?.againAt).toBeLessThanOrEqual(Date.now())
  setSystemTime(start + 23 * HOUR)
  await history.readForReceipts(PARENT, false)
  expect(looks.has(key)).toBe(true)
  setSystemTime(start + 25 * HOUR)
  await history.readForReceipts(PARENT, false)
  expect(looks.has(key)).toBe(false)
})
