import { describe, expect, test } from "bun:test"
import { buildBackgroundTaskNotificationText, buildTaskGroupNotificationText, type BackgroundTaskNotificationInput } from "./background-task-notification-template"
import { isFailureParentWake, mergeParentWakeNotifications } from "./parent-wake-dedupe"

describe("mergeParentWakeNotifications", () => {
  test("#given two task notices #when the second is merged #then both are kept in arrival order", () => {
    // given
    const noticeA = "<system-reminder>\n[BACKGROUND TASK COMPLETED]\n<task-id>bg_a</task-id>\n</system-reminder>"
    const noticeB =
      "<system-reminder>\n[BACKGROUND TASK COMPLETED]\n[ALL BACKGROUND TASKS COMPLETE]\n<task-id>bg_b</task-id>\n</system-reminder>"

    // when
    const notifications = mergeParentWakeNotifications([noticeA], noticeB)

    // then
    expect(notifications).toEqual([noticeA, noticeB])
  })

  test("#given an identical notice is already pending #when it is merged again #then it appears once", () => {
    // given
    const notice = "<system-reminder>\n[BACKGROUND TASK ERROR]\n<task-id>bg_a</task-id>\n</system-reminder>"

    // when
    const notifications = mergeParentWakeNotifications([notice], notice)

    // then
    expect(notifications).toEqual([notice])
  })
})

describe("isFailureParentWake", () => {
  const member = (id: string, statusText: BackgroundTaskNotificationInput["statusText"], ended?: "cancel"): BackgroundTaskNotificationInput => ({
    task: { id, description: id, status: "completed" }, duration: "1s", statusText, allComplete: true, remainingCount: 0,
    ...(ended && { result: { text: "Partial words", truncated: false, ended } }),
  })
  const stopped = member("bg_stopped", "CANCELLED", "cancel")

  test.each([
    ["a turn a person ended", buildBackgroundTaskNotificationText(stopped), false],
    ["a group with one", buildTaskGroupNotificationText([stopped, member("bg_done", "COMPLETED")]), false],
    ["a group in which another task failed", buildTaskGroupNotificationText([stopped, member("bg_failed", "ERROR")]), true],
    ["another cancel", buildBackgroundTaskNotificationText(member("bg_cancelled", "CANCELLED")), true],
  ])("%s", (_name, notification, failure) => {
    expect(isFailureParentWake({ notifications: [notification], shouldReply: true })).toBe(failure)
  })
})
