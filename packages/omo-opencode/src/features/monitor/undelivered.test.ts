import { noticeField } from "@oh-my-opencode/utils/background-notice"
import { describe, expect, test } from "bun:test"
import type { MonitorRecord, OutputBatch } from "./types"
import { undeliveredNotices } from "./undelivered"

const record: MonitorRecord = {
  id: "mon_1",
  command: "make",
  label: "build",
  mode: "idle",
  parentSessionId: "ses_p",
  startedAt: new Date(0),
  status: "exited",
  exitCode: 0,
  counters: {
    totalLines: 0,
    matchedLines: 0,
    unmatchedLines: 0,
    droppedMatched: 0,
    droppedUnmatched: 0,
    bytesDropped: 0,
    lastSequence: 0,
  },
  eventsDelivered: 0,
}

function batch(batchSeq: number, text: string, extra: Partial<OutputBatch> = {}): OutputBatch {
  return { monitorId: "mon_1", batchSeq, lines: [{ stream: "stdout", seq: batchSeq, text }], stillRunning: true, ...extra }
}

const recordedBytes = (notices: readonly string[]) =>
  notices.reduce((sum, notice) => sum + Buffer.byteLength(JSON.stringify(notice)), 0)

describe("undeliveredNotices", () => {
  test("#given output that fits #then every batch is one notice, oldest first", () => {
    const notices = undeliveredNotices(record, [batch(1, "one"), batch(2, "two"), batch(3, "", { lines: [], stillRunning: false })], 64 * 1024)

    expect(notices.map((notice) => noticeField(notice, "batch"))).toEqual(["1", "2", "3"])
    expect(noticeField(notices[2] ?? "", "status")).toBe("ended, exit code 0")
    expect(notices.map((notice) => noticeField(notice, "suppressed"))).toEqual([undefined, undefined, undefined])
  })

  test("#given more than the limit #then the oldest go first and the first one kept says how many events are missing", () => {
    // given: control characters take six bytes each in the file
    const batches = [
      batch(1, "\u0001".repeat(1_000), { suppressedEvents: 4 }),
      batch(2, "\u0001".repeat(1_000)),
      batch(3, "\u0001".repeat(1_000), { suppressedEvents: 1 }),
      batch(4, "", { lines: [], stillRunning: false }),
    ]
    const limit = 9_000

    // when
    const notices = undeliveredNotices(record, batches, limit)

    // then: 4 + 1 events from the first batch, 1 from the second, and the one the third had left out itself
    expect(notices.map((notice) => noticeField(notice, "batch"))).toEqual(["3", "4"])
    expect(notices.map((notice) => noticeField(notice, "suppressed"))).toEqual([expect.stringMatching(/^7 events/), undefined])
    expect(recordedBytes(notices)).toBeLessThanOrEqual(limit)
  })

  test("#given an end notice above the limit on its own #then it is kept all the same", () => {
    const notices = undeliveredNotices(record, [batch(1, "one"), batch(2, "x".repeat(2_000), { stillRunning: false })], 1_000)

    expect(notices).toHaveLength(1)
    expect(noticeField(notices[0] ?? "", "status")).toBe("ended, exit code 0")
    expect(noticeField(notices[0] ?? "", "suppressed")).toMatch(/^1 events/)
  })
})
