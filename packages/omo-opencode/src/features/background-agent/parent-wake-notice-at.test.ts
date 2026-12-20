/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { childPausedNotice, childResumedNotice } from "./child-pause"
import { runNoticesHistoryFloor } from "./parent-wake-history-floor"
import { identifyRunWakePart, noticeAt } from "./parent-wake-run-notice"
import type { BackgroundTask } from "./types"

const task: BackgroundTask = { id: "bg_child", parentSessionId: "ses_parent", parentMessageId: "msg_parent", agent: "explore",
  description: "Read", prompt: "Read", status: "running" }
const pause = (at: number) => ({ at, state: "paused" as const, park: true, by: "Meridian, which has no account that can serve its model" })

describe("notice time", () => {
  test("#given child pause and resume notices #when read back #then each carries the time of its transition", () => {
    expect(noticeAt(childPausedNotice(task, pause(1_797_000_000_123)))).toBe(1_797_000_000_123)
    expect(noticeAt(childResumedNotice(task, 120_000, 1_797_000_060_456))).toBe(1_797_000_060_456)
  })

  test("#given two pauses for the same reason #when their receipts are keyed #then the keys differ", () => {
    const first = identifyRunWakePart("ses_parent", childPausedNotice(task, pause(1_797_000_000_000)))
    const second = identifyRunWakePart("ses_parent", childPausedNotice(task, pause(1_797_000_600_000)))
    expect(first.key).not.toBe(second.key)
  })

  test("#given a notice time inside a result block #when read #then it is ignored", () => {
    expect(noticeAt("<system-reminder>\n<result>\n<notice-at>2026-12-20T00:00:00.000Z</notice-at>\n</result>\n</system-reminder>"))
      .toBeUndefined()
  })

  test("#given timed and untimed notices naming no run #when the floor is computed #then a timed one bounds it and an untimed one reads all", () => {
    const parent = `ses_${randomUUID()}`
    expect(runNoticesHistoryFloor(parent, [childPausedNotice(task, pause(5_000_000))])).toBe(4_940_000)
    expect(runNoticesHistoryFloor(parent, [childPausedNotice(task, pause(5_000_000)), "<system-reminder>\nno time\n</system-reminder>"]))
      .toBeUndefined()
  })
})
