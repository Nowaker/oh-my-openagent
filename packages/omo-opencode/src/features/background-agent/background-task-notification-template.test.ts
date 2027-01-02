import { describe, expect, test } from "bun:test"
import { noticeField, noticeJobs, noticeOfPart, noticeWire } from "@oh-my-opencode/utils/background-notice"
import { buildBackgroundTaskNotificationText, buildOldResultsNotificationText, buildTaskGroupNotificationText, mergeAnalysisNotices } from "./background-task-notification-template"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"

const body = (notification: string) => notification.split("\n\n---\n\n").slice(1).join("\n\n---\n\n")

describe("buildBackgroundTaskNotificationText", () => {
  describe("#given a completed task while siblings still run", () => {
    test("#when building its notice #then it carries its own status header, id and result", () => {
      // given
      const notification = buildBackgroundTaskNotificationText({
        task: { id: "bg_1", sessionId: "ses_1", description: "Index repo", status: "completed" },
        duration: "42s",
        statusText: "COMPLETED",
        allComplete: false,
        remainingCount: 1,
        result: { text: "found 3 call sites", truncated: false },
        usage: { toolCalls: 7 },
      })

      // then
      expect(noticeJobs(notification)[0]?.fields).toMatchObject({
        status: "completed", took: "42s, 7 tool calls", id: "bg_1", session: "ses_1", task: "Index repo", still_running: expect.stringMatching(/^1 other task, at work or queued;/),
      })
      expect(noticeField(notification, "all_done")).toBeUndefined()
      expect(body(notification)).toBe("found 3 call sites")
    })
  })

  describe("#given a child whose turn a person ended before it wrote anything", () => {
    test("#when building its notice #then it has a note and no empty result", () => {
      // given
      const notification = buildBackgroundTaskNotificationText({
        task: { id: "bg_1", description: "Index repo", status: "completed" },
        duration: "42s",
        statusText: "COMPLETED",
        allComplete: false,
        remainingCount: 1,
        result: { text: "", truncated: false, ended: "reject" },
      })

      // then
      expect(noticeField(notification, "ended_early")).toBeTruthy()
      expect(body(notification)).toBe("")
    })
  })

  describe("#given a fork a person ended before it had an answer, which counts as failed", () => {
    const member = (id: string, ended?: "cancel") => ({
      task: { id, sessionId: `ses_${id}`, description: "Fork", status: "error" as const, error: "The fork ended without an answer" },
      duration: "5s",
      statusText: "ERROR" as const,
      allComplete: true,
      remainingCount: 0,
      ...(ended && { result: { text: "", truncated: false, ended } }),
    })

    test("#when building its notice, alone or in a group #then it keeps its note and status, and only another failure asks for a decision", () => {
      // when
      const alone = buildBackgroundTaskNotificationText(member("bg_1", "cancel"))
      const group = buildTaskGroupNotificationText([member("bg_1", "cancel")])
      const withFailure = buildTaskGroupNotificationText([member("bg_1", "cancel"), member("bg_2")])

      // then
      expect(noticeField(alone, "status")).toBe("failed")
      for (const notification of [alone, group, withFailure]) expect(noticeJobs(notification)[0]?.fields.ended_early).toBeTruthy()
      for (const notification of [alone, group]) expect(noticeField(notification, "next")).toBeUndefined()
      expect(noticeField(withFailure, "next")).toBeTruthy()
    })

    test("#when building its notice, alone or in a group #then its session ID is there", () => {
      // when
      const alone = buildBackgroundTaskNotificationText(member("bg_1", "cancel"))
      const group = buildTaskGroupNotificationText([member("bg_1", "cancel")])

      // then
      for (const notification of [alone, group]) expect(noticeJobs(notification)[0]?.fields.session).toBe("ses_bg_1")
    })
  })

  describe("#given the last of the parent's tasks", () => {
    test("#when building its notice #then it carries the flag for that, which only OMO reads", () => {
      // given
      const notification = buildBackgroundTaskNotificationText({
        task: { id: "bg_2", description: "Trace", status: "completed" },
        duration: "10s",
        statusText: "COMPLETED",
        allComplete: true,
        remainingCount: 0,
      })

      // then
      expect(noticeField(notification, "all_done")).toBe("true")
      expect(noticeWire(notification)?.text).not.toContain("all_done")
      expect(body(notification)).toBe("")
    })
  })

  describe("#given a task a person stopped", () => {
    const stopped = {
      task: { id: "bg_stopped", description: "Index repo", status: "cancelled" as const, error: "Stopped by the user", stoppedByPerson: true as const },
      duration: "9s", statusText: "CANCELLED" as const, allComplete: true, remainingCount: 0,
    }
    const failed = { ...stopped, task: { id: "bg_failed", description: "Run tests", status: "error" as const, error: "boom" }, statusText: "ERROR" as const }
    const leave = "do not start it again unless the user asks for it"

    test("#when building its notice, alone or in a group #then only another failure asks for a decision", () => {
      expect(noticeField(buildBackgroundTaskNotificationText(stopped), "next")).toBe(leave)
      expect(noticeField(buildTaskGroupNotificationText([stopped]), "next")).toBeUndefined()
      const both = buildTaskGroupNotificationText([stopped, failed])
      expect(noticeField(both, "next")).toStartWith("decide about each task")
      expect(noticeJobs(both).map(({ fields }) => fields.next)).toEqual([leave, undefined])
    })

    test("#when the looks an earlier process left are merged #then only another failure asks for a decision", () => {
      const turnEnded = { ...stopped, task: { ...stopped.task, error: undefined }, result: { text: "", truncated: false, ended: "cancel" as const } }
      const rejected = { ...failed, result: { text: "", truncated: false, ended: "reject" as const } }
      const merged = (...members: Array<Parameters<typeof buildBackgroundTaskNotificationText>[0]>) =>
        noticeField(mergeAnalysisNotices(members.map(buildBackgroundTaskNotificationText), { of: members.length, missing: [] }), "next")
      for (const left of [stopped, turnEnded, rejected]) {
        expect(merged(left)).toBeUndefined()
        expect(merged(left, failed)).toStartWith("decide whether to retry it")
      }
    })
  })

  describe("#given a failed task", () => {
    test("#when building its notice #then the failure header and error are present", () => {
      // given
      const notification = buildBackgroundTaskNotificationText({
        task: { id: "bg_3", description: "Build", status: "error", error: "provider 500" },
        duration: "3s",
        statusText: "ERROR",
        allComplete: true,
        remainingCount: 0,
      })

      // then
      expect(noticeField(notification, "status")).toBe("failed")
      expect(noticeField(notification, "error")).toBe("provider 500")
    })
  })

  describe("#given a truncated result", () => {
    test("#when building its notice #then it points at background_output for the rest", () => {
      // given
      const notification = buildBackgroundTaskNotificationText({
        task: { id: "bg_4", description: "Long", status: "completed" },
        duration: "1m",
        statusText: "COMPLETED",
        allComplete: true,
        remainingCount: 0,
        result: { text: "partial", truncated: true },
      })

      // then
      expect(noticeField(notification, "cut")).toContain('background_output(task_id="bg_4")')
    })
  })

  describe("#given an undefined description", () => {
    test("#when building its notice #then it is named by its id", () => {
      // given
      const notification = buildBackgroundTaskNotificationText({
        task: { id: "bg_xyz789", description: unsafeTestValue<string>(undefined), status: "completed" },
        duration: "3s",
        statusText: "COMPLETED",
        allComplete: false,
        remainingCount: 2,
      })

      // then
      expect(notification).not.toContain("undefined")
      expect(noticeField(notification, "task")).toBe("bg_xyz789")
    })
  })

  describe("#given retry attempt history", () => {
    test("#when building its notice #then every attempt is listed with model and session", () => {
      // given
      const notification = buildBackgroundTaskNotificationText({
        task: {
          id: "task-3",
          description: "Fallback task",
          status: "completed",
          attempts: [
            {
              attemptId: "att-1",
              attemptNumber: 1,
              sessionId: "ses-primary",
              providerId: "genai-proxy-openai",
              modelId: "gpt-5.6-luna-fast",
              status: "error",
              error: "Forbidden",
            },
            {
              attemptId: "att-2",
              attemptNumber: 2,
              sessionId: "ses-fallback",
              providerId: "anthropic",
              modelId: "claude-haiku-4.5",
              status: "completed",
            },
          ],
        },
        duration: "10s",
        statusText: "COMPLETED",
        allComplete: true,
        remainingCount: 0,
      })

      // then
      expect(noticeField(notification, "attempts")).toBe(
        "1 error on genai-proxy-openai/gpt-5.6-luna-fast in ses-primary (Forbidden); 2 completed on anthropic/claude-haiku-4.5 in ses-fallback",
      )
    })
  })
})

test("a list of old results has one entry per task, with a plain title, and keeps every run for recovery", () => {
  const at = Date.parse("2026-12-23T22:02:44.169Z")
  const list = buildOldResultsNotificationText([
    { taskId: "bg_1", runId: "run-a", sessionId: "ses_1", title: "[deep-high] Fork: wind down (@Sisyphus-Junior subagent)", at },
    { taskId: "bg_2", runId: "run-b", title: "[lock-fix] Read the lock" },
    { taskId: "bg_1", runId: "run-c", sessionId: "ses_1", title: "Fork: wind down", at: at - 1 },
  ])
  expect(noticeJobs(list).map(({ id, runs, fields }) => [id, runs, fields.task, fields.last_active])).toEqual([
    ["bg_1", ["run-a", "run-c"], "Fork: wind down", "2026-12-23T22:02Z"],
    ["bg_2", ["run-b"], "[lock-fix] Read the lock", undefined],
  ])
  const wire = noticeWire(list)
  expect(wire?.text).not.toContain("run-a")
  expect(noticeOfPart({ text: wire?.text, metadata: { backgroundNotice: wire?.mark } })).toBe(list)
})
