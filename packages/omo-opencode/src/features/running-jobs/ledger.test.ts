import { afterEach, describe, expect, mock, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import { mayHaveRecordedJobs, openedSession, RunningJobsLedger, sessionFromArgv } from "./ledger"
import type { RunningJob } from "./types"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "omo-running-jobs-"))
  roots.push(root)
  return root
}

const task: RunningJob = {
  kind: "task",
  id: "bg_1",
  sessionId: "ses_parent",
  description: "review",
  startedAt: "2026-11-10T00:00:00.000Z",
  childSessionId: "ses_child",
  agent: "Sisyphus-Junior",
}

function ledger(
  root: string,
  jobs: { current: RunningJob[] },
  lost: Array<[string, RunningJob[]]>,
  alive = new Set<number>(),
) {
  return new RunningJobsLedger({
    root,
    pid: 100,
    hostname: "host",
    isAlive: (pid) => alive.has(pid),
    sources: [() => jobs.current],
    onLost: (sessionID, found) => { lost.push([sessionID, found]) },
  })
}

describe("mayHaveRecordedJobs", () => {
  const record = (owner: object, jobs: readonly RunningJob[] = [task]) =>
    JSON.stringify({ version: 1, sessionId: "ses_parent", owner, updatedAt: "2026-11-10T00:00:00.000Z", jobs })
  const gone = Bun.spawnSync(["true"]).pid

  test.each([
    ["no record", undefined, false],
    ["a job of a process that runs", record({ pid: process.pid, hostname: hostname() }), true],
    ["a job of a process that is gone", record({ pid: gone, hostname: hostname() }), false],
    ["a record without jobs", record({ pid: process.pid, hostname: hostname() }, []), false],
    ["a job on another host", record({ pid: gone, hostname: "elsewhere" }), true],
    ["a record that cannot be read", "{", true],
  ])("#given %s #then it says %p", (_name, body, expected) => {
    const root = scratch()
    if (body !== undefined) writeFileSync(join(root, "ses_parent.json"), body as string)
    expect(mayHaveRecordedJobs("ses_parent", root)).toBe(expected as boolean)
  })
})

describe("RunningJobsLedger", () => {
  test("#given a session with an unfinished job #when flushed #then its file lists the job until the job ends", () => {
    // given
    const root = scratch()
    const jobs = { current: [task] }
    const subject = ledger(root, jobs, [])

    // when
    subject.flush()

    // then
    const record = JSON.parse(readFileSync(subject.path("ses_parent"), "utf8"))
    expect(record).toMatchObject({
      version: 1,
      sessionId: "ses_parent",
      owner: { pid: 100, hostname: "host" },
      jobs: [task],
    })

    // when
    jobs.current = []
    subject.flush()

    // then
    expect(existsSync(subject.path("ses_parent"))).toBe(false)
  })

  test("#given a shutdown #when the jobs end afterwards #then the file still lists them", () => {
    const root = scratch()
    const jobs = { current: [task] }
    const subject = ledger(root, jobs, [])
    subject.flush()

    subject.shutdown()
    jobs.current = []
    subject.flush()

    expect(JSON.parse(readFileSync(subject.path("ses_parent"), "utf8")).jobs).toEqual([task])
  })

  test("#given a file left by a dead process #when the session is claimed #then its jobs are reported once and the file is gone", () => {
    // given
    const root = scratch()
    const earlier = ledger(root, { current: [task] }, [])
    earlier.flush()
    const lost: Array<[string, RunningJob[]]> = []
    const next = new RunningJobsLedger({
      root,
      pid: 200,
      hostname: "host",
      isAlive: () => false,
      sources: [],
      onLost: (s, j) => { lost.push([s, j]) },
    })

    // when
    next.claimSession("ses_parent")
    next.claimSession("ses_parent")

    // then
    expect(lost).toEqual([["ses_parent", [task]]])
    expect(existsSync(next.path("ses_parent"))).toBe(false)
  })

  test("#given a file whose owner still runs #when the session is claimed #then nothing is reported and the file stays", () => {
    const root = scratch()
    ledger(root, { current: [task] }, []).flush()
    const lost: Array<[string, RunningJob[]]> = []
    const next = new RunningJobsLedger({
      root,
      pid: 200,
      hostname: "host",
      isAlive: (pid) => pid === 100,
      sources: [],
      onLost: (s, j) => { lost.push([s, j]) },
    })

    next.claimSession("ses_parent")

    expect(lost).toEqual([])
    expect(existsSync(next.path("ses_parent"))).toBe(true)
  })

  test("#given a file left by a dead process #when the new process records its own job for that session #then the old jobs are reported first", () => {
    // given
    const root = scratch()
    ledger(root, { current: [task] }, []).flush()
    const lost: Array<[string, RunningJob[]]> = []
    const fresh = { ...task, id: "bg_2", childSessionId: "ses_child2" }
    const next = new RunningJobsLedger({
      root,
      pid: 200,
      hostname: "host",
      isAlive: () => false,
      sources: [() => [fresh]],
      onLost: (s, j) => { lost.push([s, j]) },
    })

    // when
    next.flush()

    // then
    expect(lost).toEqual([["ses_parent", [task]]])
    expect(JSON.parse(readFileSync(next.path("ses_parent"), "utf8")).jobs).toEqual([fresh])
  })

  test("#given an unreadable file #when claimed #then nothing is reported", () => {
    const root = scratch()
    const subject = ledger(root, { current: [] }, [])
    writeFileSync(subject.path("ses_parent"), "{not json")
    const lost: Array<[string, RunningJob[]]> = []
    const next = new RunningJobsLedger({
      root,
      pid: 200,
      hostname: "host",
      isAlive: () => false,
      sources: [],
      onLost: (s, j) => { lost.push([s, j]) },
    })

    next.claimSession("ses_parent")

    expect(lost).toEqual([])
  })
})

describe("sessionFromArgv", () => {
  test("#given the ways opencode is told its session #then each is read", () => {
    expect(sessionFromArgv(["opencode", "-s", "ses_a", "/dir"])).toBe("ses_a")
    expect(sessionFromArgv(["opencode", "run", "--session", "ses_b"])).toBe("ses_b")
    expect(sessionFromArgv(["opencode", "--session=ses_c"])).toBe("ses_c")
    expect(sessionFromArgv(["opencode", "/dir"])).toBeUndefined()
  })

  test("#given a tab that opens a fork of the session #then it did not open the session itself", () => {
    expect(sessionFromArgv(["opencode", "-s", "ses_a", "--fork"])).toBeUndefined()
    expect(sessionFromArgv(["opencode", "--fork", "--session=ses_a"])).toBeUndefined()
  })

  test("#given a prompt that names a session or a flag #then only what comes before the prompt counts", () => {
    // ps prints the command line without quotes, so the prompt's words look like arguments of their own.
    expect(sessionFromArgv(["opencode", "--prompt", "resume", "-s", "ses_quoted"])).toBeUndefined()
    expect(sessionFromArgv(["opencode", "--prompt=resume", "--session=ses_quoted"])).toBeUndefined()
    expect(sessionFromArgv(["opencode", "-s", "ses_a", "--prompt", "try", "--fork"])).toBe("ses_a")
  })

  test("#given a plugin in a worker thread, whose argv lacks the process's #when the opened session is read #then it comes from the process command line", () => {
    expect(openedSession(["/usr/bin/bun", "/worker.js"], () => ["opencode", "-s", "ses_tab", "/dir"])).toBe("ses_tab")
    expect(openedSession(["opencode", "-s", "ses_argv"], () => ["opencode"])).toBe("ses_argv")
    expect(openedSession(["/usr/bin/bun", "/worker.js"], () => undefined)).toBeUndefined()
  })

  test("#given `opencode run`, whose own argv is complete #when its message names a session #then the process command line is not asked", () => {
    const asked = mock(() => ["opencode", "run", "resume", "-s", "ses_quoted"])
    expect(openedSession(["/usr/bin/bun", "/opencode/index.ts", "run", "resume -s ses_quoted"], asked)).toBeUndefined()
    expect(openedSession(["opencode", "/$bunfs/root/index.js", "run", "-s", "ses_run", "go on"], asked)).toBe("ses_run")
    expect(asked).not.toHaveBeenCalled()
  })
})
