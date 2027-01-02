import { noticeJobs } from "@oh-my-opencode/utils/background-notice"
import { describe, expect, test } from "bun:test"
import { formatLostJobNotice, resumeCallFor } from "./lost-notice"
import type { RunningJob } from "./types"

const base = { sessionId: "ses_parent", description: "ticks", startedAt: "2026-11-10T00:00:00.000Z" }

describe("lost job notice", () => {
  test("#given each kind #when formatted #then it says what was lost and gives the call that resumes it", () => {
    const task: RunningJob = {
      ...base,
      kind: "task",
      id: "bg_1",
      childSessionId: "ses_child",
      agent: "Sisyphus-Junior",
    }
    const monitor: RunningJob = {
      ...base,
      kind: "monitor",
      id: "mon_1",
      command: "for i in 1 2; do echo $i; done",
      timeoutMs: 60_000,
    }
    const bash: RunningJob = { ...base, kind: "bash", id: "bash_1", command: "make build", outputPath: "/tmp/out" }

    expect(noticeJobs(formatLostJobNotice(task))[0]?.fields).toMatchObject({ status: expect.stringMatching(/^lost/), id: "bg_1", session: "ses_child", task: "ticks" })
    expect(noticeJobs(formatLostJobNotice(monitor))[0]?.fields).toMatchObject({ id: "mon_1", monitor: "ticks" })
    expect(noticeJobs(formatLostJobNotice(bash))[0]?.fields).toMatchObject({ id: "bash_1", command: "make build", output_so_far: "/tmp/out" })
    expect(formatLostJobNotice(task)).toEndWith(`\n\n${resumeCallFor(task)}`)
    expect(resumeCallFor(task)).toStartWith(
      'task(task_id="ses_child", subagent_type="Sisyphus-Junior", run_in_background=true',
    )
    expect(resumeCallFor(monitor)).toBe(
      'monitor(description="ticks", command="for i in 1 2; do echo $i; done", timeout_ms=60000)',
    )
    expect(resumeCallFor(bash)).toBe('bash(command="make build", description="ticks", run_in_background=true)')
  })

  test("#given a task that never started #then the call starts it again with its prompt", () => {
    const pending: RunningJob = { ...base, kind: "task", id: "bg_2", agent: "Sisyphus-Junior", prompt: "count to 3" }
    expect(resumeCallFor(pending)).toContain('prompt="count to 3"')
    expect(resumeCallFor(pending)).not.toContain("task_id")
  })
})
