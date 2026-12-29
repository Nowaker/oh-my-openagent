import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test"
import { existsSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRalphLoopHook } from "./index"
import { ULTRAWORK_VERIFICATION_PROMISE } from "./constants"
import { clearState, writeState } from "./storage"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import type { RalphLoopState } from "./types"

const realImmediate = setImmediate
const drainReady = () => new Promise<void>((resolve) => realImmediate(resolve))

describe("ulw-loop verification", () => {
  const testDir = join(tmpdir(), `ulw-loop-verification-${Date.now()}`)
  let promptCalls: Array<{ sessionID: string; text: string }>
  let toastCalls: Array<{ title: string; message: string; variant: string }>
  let abortCalls: Array<{ id: string }>
  let parentTranscriptPath: string
  let oracleTranscriptPath: string
  let fixtureMessages: Record<string, unknown[]>

  function seedSdkMessages(path: string, fixture: string): void {
    const id = path === parentTranscriptPath ? "session-123" : "ses-oracle"
    fixtureMessages[id] = fixture.trim().split("\n").map((line) => {
      const entry = JSON.parse(line) as {
        type: string; timestamp: string; content?: string; tool_output?: string | { output: string }
      }
      const output = typeof entry.tool_output === "string" ? entry.tool_output : entry.tool_output?.output
      const part = entry.type === "tool_result"
        ? { type: "tool", tool: "task", state: { status: "completed", output, time: { end: Date.parse(entry.timestamp) } } }
        : { type: "text", text: entry.content }
      return { info: { role: "assistant", finish: "end_turn" }, parts: [part] }
    })
  }

  function createMockPluginInput() {
    return unsafeTestValue<Parameters<typeof createRalphLoopHook>[0]>({
      client: {
        session: {
          promptAsync: async (opts: {
            path: { id: string }
            body: { parts: Array<{ type: string; text: string }> }
          }) => {
            promptCalls.push({
              sessionID: opts.path.id,
              text: opts.body.parts[0].text,
            })
            return {}
          },
          messages: async ({ path }: { path: { id: string } }) => ({ data: fixtureMessages[path.id] ?? [] }),
          abort: async (opts: { path: { id: string } }) => {
            abortCalls.push({ id: opts.path.id })
            return {}
          },
        },
        tui: {
          showToast: async (opts: { body: { title: string; message: string; variant: string } }) => {
            toastCalls.push(opts.body)
            return {}
          },
        },
      },
      directory: testDir,
    })
  }

  function requireState(state: RalphLoopState | null): RalphLoopState {
    expect(state).not.toBeNull()
    if (state === null) {
      throw new Error("Expected ralph loop state")
    }
    return state
  }

  beforeEach(() => {
    promptCalls = []
    toastCalls = []
    abortCalls = []
    fixtureMessages = {}
    parentTranscriptPath = join(testDir, "transcript-parent.jsonl")
    oracleTranscriptPath = join(testDir, "transcript-oracle.jsonl")

    if (!existsSync(testDir)) {
      mkdirSync(testDir, { recursive: true })
    }

    clearState(testDir)
  })

  afterEach(() => {
    clearState(testDir)
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true })
    }
  })

  test.each([0, 12])("ULW owns deferred verification after %i additional unreadable retries", async (deferrals) => {
    const ctx = createMockPluginInput()
    let readable = false
    let completionRead = false
    Object.assign(ctx.client.session, { messages: async () => {
      if (!completionRead) {
        completionRead = true
        return { data: [{ info: { role: "assistant", finish: "end_turn" }, parts: [{ type: "text", text: "<promise>DONE</promise>" }] }] }
      }
      return readable ? { data: [] } : { error: { name: "HistoryTimeout" } }
    } })
    const hook = createRalphLoopHook(ctx, { idleSettleMs: 0, getTranscriptPath: () => parentTranscriptPath })
    const sessionID = "ses_ulw_unknown_history"
    hook.startLoop(sessionID, "Build API", { ultrawork: true, messageCountAtStart: 0 })
    const idle = () => hook.event({ event: { type: "session.idle", properties: { sessionID } } })
    jest.useFakeTimers()
    try {
      const first = idle()
      await drainReady()
      jest.advanceTimersByTime(150)
      await first
      expect(hook.getState()?.verification_pending).toBeUndefined()
      expect(promptCalls).toHaveLength(0)
      expect(toastCalls.some(({ title }) => title === "ULTRAWORK LOOP")).toBe(false)
      for (let index = 0; index < deferrals; index++) {
        jest.advanceTimersByTime(1_000)
        await drainReady()
        jest.advanceTimersByTime(150)
        await drainReady()
      }
      readable = true
      jest.advanceTimersByTime(deferrals === 0 ? 1_000 : 5_000)
      await drainReady()
      jest.advanceTimersByTime(150)
      await drainReady()
      expect(hook.getState()?.verification_pending).toBe(true)
      expect(promptCalls).toHaveLength(1)
    } finally { jest.useRealTimers() }
  })

  test("#given ulw loop emits DONE #when idle fires #then verification phase starts instead of completing", async () => {
    const hook = createRalphLoopHook(createMockPluginInput(), {
      idleSettleMs: 0,
      getTranscriptPath: (sessionID) => (sessionID === "ses-oracle" ? oracleTranscriptPath : parentTranscriptPath),
    })
    hook.startLoop("session-123", "Build API", { ultrawork: true })
    seedSdkMessages(
      parentTranscriptPath,
      `${JSON.stringify({ type: "tool_result", timestamp: new Date().toISOString(), tool_output: { output: "done <promise>DONE</promise>" } })}\n`,
    )

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "session-123" } } })

    expect(hook.getState()?.verification_pending).toBeUndefined()
    expect(hook.getState()?.completion_promise).toBe("DONE")
    expect(hook.getState()?.iteration).toBe(2)
    expect(promptCalls).toHaveLength(1)
    expect(toastCalls.some((toast) => toast.title === "ULTRAWORK LOOP COMPLETE!")).toBe(false)
  })

  test("#given ulw loop is awaiting verification #when VERIFIED appears in oracle session #then loop completes", async () => {
    const hook = createRalphLoopHook(createMockPluginInput(), {
      idleSettleMs: 0,
      getTranscriptPath: (sessionID) => (sessionID === "ses-oracle" ? oracleTranscriptPath : parentTranscriptPath),
    })
    hook.startLoop("session-123", "Build API", { ultrawork: true })
    seedSdkMessages(
      parentTranscriptPath,
      `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), content: "done <promise>DONE</promise>" })}\n`,
    )

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "session-123" } } })
    writeState(testDir, {
      ...requireState(hook.getState()),
      verification_session_id: "ses-oracle",
    })
    seedSdkMessages(
      oracleTranscriptPath,
      `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), content: `verified <promise>${ULTRAWORK_VERIFICATION_PROMISE}</promise>` })}\n`,
    )

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "session-123" } } })

    expect(hook.getState()).toBeNull()
    expect(toastCalls.some((toast) => toast.title === "ULTRAWORK LOOP COMPLETE!")).toBe(true)
  })

  test("#given ulw loop is awaiting verification #when oracle session idles with VERIFIED #then loop completes without parent idle", async () => {
    const hook = createRalphLoopHook(createMockPluginInput(), {
      idleSettleMs: 0,
      getTranscriptPath: (sessionID) => (sessionID === "ses-oracle" ? oracleTranscriptPath : parentTranscriptPath),
    })
    hook.startLoop("session-123", "Build API", { ultrawork: true })
    seedSdkMessages(
      parentTranscriptPath,
      `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), content: "done <promise>DONE</promise>" })}\n`,
    )

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "session-123" } } })
    writeState(testDir, {
      ...requireState(hook.getState()),
      verification_session_id: "ses-oracle",
    })
    seedSdkMessages(
      oracleTranscriptPath,
      `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), content: `verified <promise>${ULTRAWORK_VERIFICATION_PROMISE}</promise>` })}\n`,
    )

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "ses-oracle" } } })

    expect(hook.getState()).toBeNull()
    expect(toastCalls.some((toast) => toast.title === "ULTRAWORK LOOP COMPLETE!")).toBe(true)
  })

  test("#given ulw loop is awaiting verification #when oracle transcript stores VERIFIED inside tool_result #then loop completes", async () => {
    const hook = createRalphLoopHook(createMockPluginInput(), {
      idleSettleMs: 0,
      getTranscriptPath: (sessionID) => (sessionID === "ses-oracle" ? oracleTranscriptPath : parentTranscriptPath),
    })
    hook.startLoop("session-123", "Build API", { ultrawork: true })
    seedSdkMessages(
      parentTranscriptPath,
      `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), content: "done <promise>DONE</promise>" })}\n`,
    )

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "session-123" } } })
    writeState(testDir, {
      ...requireState(hook.getState()),
      verification_session_id: "ses-oracle",
    })
    seedSdkMessages(
      oracleTranscriptPath,
      `${JSON.stringify({
        type: "tool_result",
        timestamp: new Date().toISOString(),
        tool_output: `Task completed.\n\nAgent: oracle\n\n<promise>${ULTRAWORK_VERIFICATION_PROMISE}</promise>\n\n<task_metadata>\nsession_id: ses-oracle\n</task_metadata>`,
      })}\n`,
    )

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "ses-oracle" } } })

    expect(hook.getState()).toBeNull()
    expect(toastCalls.some((toast) => toast.title === "ULTRAWORK LOOP COMPLETE!")).toBe(true)
  })

  test.each([
    { agent: "oracle", status: "completed", promise: "VERIFIED", age: 0, completes: true },
    { agent: "explore", status: "completed", promise: "VERIFIED", age: 0, completes: false },
    { agent: "oracle", status: "running", promise: "VERIFIED", age: 0, completes: false },
    { agent: "oracle", status: "completed", promise: "VERIFIED", age: 1, completes: false },
    { agent: "oracle", status: "completed", promise: "DONE", age: 0, completes: false },
  ])("fileless SDK completion: $agent $status $promise (age $age)", async ({ agent, status, promise, age, completes }) => {
    const ctx = createMockPluginInput()
    const hook = createRalphLoopHook(ctx, { idleSettleMs: 0, getTranscriptPath: () => oracleTranscriptPath })
    hook.startLoop("session-123", "Build API")
    const state = requireState(hook.getState())
    if (promise === ULTRAWORK_VERIFICATION_PROMISE) {
      writeState(testDir, {
        ...state,
        ultrawork: true,
        completion_promise: promise,
        verification_pending: true,
        verification_session_id: "ses-oracle",
      })
    }
    const end = Date.parse(state.started_at) - age
    const output = `Agent: ${agent}\n\n<promise>${promise}</promise>`
    ctx.client.session.messages = async () => unsafeTestValue({ data: [{
      info: { role: "assistant" },
      parts: [{ type: "tool", tool: "task", state: { status, output, time: { start: end - 1, end } } }],
    }] })

    expect(existsSync(oracleTranscriptPath)).toBe(false)
    const sessionID = promise === "DONE" ? "session-123" : "ses-oracle"
    await hook.event({ event: { type: "session.idle", properties: { sessionID } } })

    expect(hook.getState() === null).toBe(completes)
  })

  test("#given ulw loop is awaiting verification without oracle session #when parent idles again #then loop continues until oracle verifies", async () => {
    const hook = createRalphLoopHook(createMockPluginInput(), {
      idleSettleMs: 0,
      getTranscriptPath: (sessionID) => (sessionID === "ses-oracle" ? oracleTranscriptPath : parentTranscriptPath),
    })
    hook.startLoop("session-123", "Build API", { ultrawork: true })
    seedSdkMessages(
      parentTranscriptPath,
      `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), content: "done <promise>DONE</promise>" })}\n`,
    )

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "session-123" } } })
    const stateAfterDone = hook.getState()

    await hook.event({ event: { type: "message.part.updated", properties: { sessionID: "session-123" } } })
    await hook.event({ event: { type: "session.idle", properties: { sessionID: "session-123" } } })

    expect(stateAfterDone?.verification_pending).toBe(true)
    expect(hook.getState()?.iteration).toBe(2)
    expect(hook.getState()?.completion_promise).toBe("DONE")
    expect(hook.getState()?.verification_pending).toBeUndefined()
    expect(promptCalls).toHaveLength(2)
    expect(promptCalls[1]?.sessionID).toBe("session-123")
    expect(promptCalls[1]?.text).toContain("Build API")
  })

  test("#given ulw loop is awaiting oracle verification #when parent idles before VERIFIED arrives #then loop continues instead of waiting", async () => {
    const hook = createRalphLoopHook(createMockPluginInput(), {
      idleSettleMs: 0,
      getTranscriptPath: (sessionID) => (sessionID === "ses-oracle" ? oracleTranscriptPath : parentTranscriptPath),
    })
    hook.startLoop("session-123", "Build API", { ultrawork: true })
    seedSdkMessages(
      parentTranscriptPath,
      `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), content: "done <promise>DONE</promise>" })}\n`,
    )

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "session-123" } } })
    writeState(testDir, {
      ...requireState(hook.getState()),
      verification_session_id: "ses-oracle",
    })
    seedSdkMessages(
      oracleTranscriptPath,
      `${JSON.stringify({ type: "tool_result", timestamp: new Date().toISOString(), tool_output: { output: "still checking" } })}\n`,
    )
    const stateBeforeWait = hook.getState()

    await hook.event({ event: { type: "message.part.updated", properties: { sessionID: "session-123" } } })
    await hook.event({ event: { type: "session.idle", properties: { sessionID: "session-123" } } })

    expect(stateBeforeWait?.verification_session_id).toBe("ses-oracle")
    expect(hook.getState()?.iteration).toBe(2)
    expect(hook.getState()?.completion_promise).toBe("DONE")
    expect(hook.getState()?.verification_pending).toBeUndefined()
    expect(hook.getState()?.verification_session_id).toBeUndefined()
    expect(promptCalls).toHaveLength(2)
    expect(promptCalls[1]?.sessionID).toBe("session-123")
    expect(promptCalls[1]?.text).toContain("Build API")
  })

  test("#given oracle verification fails #when oracle session idles #then main session receives retry instructions", async () => {
    const sessionMessages: Record<string, unknown[]> = {
      "session-123": [{}, {}, {}],
    }
    const hook = createRalphLoopHook(
      {
        ...createMockPluginInput(),
        client: {
          ...createMockPluginInput().client,
          session: {
            ...createMockPluginInput().client.session,
            messages: async (opts: { path: { id: string } }) => ({
              data: [...(sessionMessages[opts.path.id] ?? []), ...(fixtureMessages[opts.path.id] ?? [])],
            }),
          },
        },
      } as Parameters<typeof createRalphLoopHook>[0],
      {
        idleSettleMs: 0,
        getTranscriptPath: (sessionID) => (sessionID === "ses-oracle" ? oracleTranscriptPath : parentTranscriptPath),
      },
    )
    hook.startLoop("session-123", "Build API", { ultrawork: true })
    seedSdkMessages(
      parentTranscriptPath,
      `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), content: "done <promise>DONE</promise>" })}\n`,
    )

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "session-123" } } })
    writeState(testDir, {
      ...requireState(hook.getState()),
      verification_session_id: "ses-oracle",
    })
    seedSdkMessages(
      oracleTranscriptPath,
      `${JSON.stringify({ type: "tool_result", timestamp: new Date().toISOString(), tool_output: { output: "verification failed: missing tests" } })}\n`,
    )

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "ses-oracle" } } })

    expect(hook.getState()?.iteration).toBe(2)
    expect(hook.getState()?.completion_promise).toBe("DONE")
    expect(hook.getState()?.verification_pending).toBeUndefined()
    expect(hook.getState()?.verification_session_id).toBeUndefined()
    expect(hook.getState()?.message_count_at_start).toBe(4)
    expect(promptCalls).toHaveLength(2)
    expect(promptCalls[1]?.sessionID).toBe("session-123")
    expect(promptCalls[1]?.text).toContain("Build API")
  })

  test("#given ulw loop without max iterations #when it continues #then it stays unbounded", async () => {
    const hook = createRalphLoopHook(createMockPluginInput(), {
      idleSettleMs: 0,
      getTranscriptPath: (sessionID) => (sessionID === "ses-oracle" ? oracleTranscriptPath : parentTranscriptPath),
    })
    hook.startLoop("session-123", "Build API", { ultrawork: true })

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "session-123" } } })

    expect(hook.getState()?.iteration).toBe(2)
    expect(hook.getState()?.max_iterations).toBe(500)
    expect(promptCalls[0].text).toContain("Build API")
  })

  test("#given prior transcript completion from older run #when new ulw loop starts #then old completion is ignored", async () => {
    seedSdkMessages(
      parentTranscriptPath,
      `${JSON.stringify({ type: "assistant", timestamp: "2000-01-01T00:00:00.000Z", content: "old <promise>DONE</promise>" })}\n`,
    )
    const hook = createRalphLoopHook(createMockPluginInput(), {
      idleSettleMs: 0,
      getTranscriptPath: (sessionID) => (sessionID === "ses-oracle" ? oracleTranscriptPath : parentTranscriptPath),
    })
    hook.startLoop("session-123", "Build API", { ultrawork: true, messageCountAtStart: 1 })

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "session-123" } } })

    expect(hook.getState()?.iteration).toBe(2)
    expect(hook.getState()?.verification_pending).toBeUndefined()
    expect(promptCalls).toHaveLength(1)
  })

  test("#given ulw loop was awaiting verification #when same session starts again #then verification state is overwritten", async () => {
    const hook = createRalphLoopHook(createMockPluginInput(), {
      idleSettleMs: 0,
      getTranscriptPath: (sessionID) => (sessionID === "ses-oracle" ? oracleTranscriptPath : parentTranscriptPath),
    })
    hook.startLoop("session-123", "Build API", { ultrawork: true })
    seedSdkMessages(
      parentTranscriptPath,
      `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), content: "done <promise>DONE</promise>" })}\n`,
    )

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "session-123" } } })
    hook.startLoop("session-123", "Restarted task", { ultrawork: true })

    expect(hook.getState()?.prompt).toBe("Restarted task")
    expect(hook.getState()?.verification_pending).toBeUndefined()
    expect(hook.getState()?.completion_promise).toBe("DONE")
  })

  test("#given ulw loop was awaiting verification #when different session starts a new ulw loop #then prior verification state is overwritten", async () => {
    const hook = createRalphLoopHook(createMockPluginInput(), {
      idleSettleMs: 0,
      getTranscriptPath: (sessionID) => (sessionID === "ses-oracle" ? oracleTranscriptPath : parentTranscriptPath),
    })
    hook.startLoop("session-123", "Build API", { ultrawork: true })
    seedSdkMessages(
      parentTranscriptPath,
      `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), content: "done <promise>DONE</promise>" })}\n`,
    )

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "session-123" } } })
    hook.startLoop("session-456", "Ship CLI", { ultrawork: true })

    expect(hook.getState()?.session_id).toBe("session-456")
    expect(hook.getState()?.prompt).toBe("Ship CLI")
    expect(hook.getState()?.verification_pending).toBeUndefined()
    expect(hook.getState()?.completion_promise).toBe("DONE")
  })

  test("#given verification state was overwritten by different ulw loop #when stale oracle session idles #then new loop remains active", async () => {
    const hook = createRalphLoopHook(createMockPluginInput(), {
      idleSettleMs: 0,
      getTranscriptPath: (sessionID) => (sessionID === "ses-oracle-old" ? oracleTranscriptPath : parentTranscriptPath),
    })
    hook.startLoop("session-123", "Build API", { ultrawork: true })
    seedSdkMessages(
      parentTranscriptPath,
      `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), content: "done <promise>DONE</promise>" })}\n`,
    )

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "session-123" } } })
    writeState(testDir, {
      ...requireState(hook.getState()),
      verification_session_id: "ses-oracle-old",
    })
    hook.startLoop("session-456", "Ship CLI", { ultrawork: true })
    seedSdkMessages(
      oracleTranscriptPath,
      `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), content: `verified <promise>${ULTRAWORK_VERIFICATION_PROMISE}</promise>` })}\n`,
    )

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "ses-oracle-old" } } })

    expect(hook.getState()?.session_id).toBe("session-456")
    expect(hook.getState()?.prompt).toBe("Ship CLI")
    expect(hook.getState()?.iteration).toBe(1)
    expect(toastCalls.some((toast) => toast.title === "ULTRAWORK LOOP COMPLETE!")).toBe(false)
  })

  test("#given verification state was overwritten by restarted ulw loop #when stale oracle session idles #then restarted loop remains active", async () => {
    const hook = createRalphLoopHook(createMockPluginInput(), {
      idleSettleMs: 0,
      getTranscriptPath: (sessionID) => (sessionID === "ses-oracle-old" ? oracleTranscriptPath : parentTranscriptPath),
    })
    hook.startLoop("session-123", "Build API", { ultrawork: true })
    seedSdkMessages(
      parentTranscriptPath,
      `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), content: "done <promise>DONE</promise>" })}\n`,
    )

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "session-123" } } })
    writeState(testDir, {
      ...requireState(hook.getState()),
      verification_session_id: "ses-oracle-old",
    })
    hook.startLoop("session-123", "Restarted task", { ultrawork: true })
    seedSdkMessages(
      oracleTranscriptPath,
      `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), content: `verified <promise>${ULTRAWORK_VERIFICATION_PROMISE}</promise>` })}\n`,
    )

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "ses-oracle-old" } } })

    expect(hook.getState()?.session_id).toBe("session-123")
    expect(hook.getState()?.prompt).toBe("Restarted task")
    expect(hook.getState()?.iteration).toBe(1)
    expect(hook.getState()?.verification_pending).toBeUndefined()
    expect(toastCalls.some((toast) => toast.title === "ULTRAWORK LOOP COMPLETE!")).toBe(false)
  })

  test("#given parent session emits VERIFIED #when oracle session is not tracked #then ulw loop completes from parent session evidence", async () => {
    const hook = createRalphLoopHook(createMockPluginInput(), {
      idleSettleMs: 0,
      getTranscriptPath: (sessionID) => (sessionID === "ses-oracle" ? oracleTranscriptPath : parentTranscriptPath),
    })
    hook.startLoop("session-123", "Build API", { ultrawork: true })
    seedSdkMessages(
      parentTranscriptPath,
      `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), content: "done <promise>DONE</promise>" })}\n`,
    )

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "session-123" } } })
    seedSdkMessages(
      parentTranscriptPath,
      `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), content: "done <promise>DONE</promise>" })}\n${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), content: `verified <promise>${ULTRAWORK_VERIFICATION_PROMISE}</promise>` })}\n`,
    )

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "session-123" } } })

    expect(hook.getState()).toBeNull()
    expect(toastCalls.some((toast) => toast.title === "ULTRAWORK LOOP COMPLETE!")).toBe(true)
  })

  test("#given parent session has non-assistant oracle tool result #when oracle session is not tracked #then ulw loop completes from parent session evidence", async () => {
    const sessionMessages: Record<string, unknown[]> = {
      "session-123": [],
    }
    const baseInput = createMockPluginInput()
    const hook = createRalphLoopHook(
      {
        ...baseInput,
        client: {
          ...baseInput.client,
          session: {
            ...baseInput.client.session,
            messages: async (opts: { path: { id: string } }) => ({
              data: [...(sessionMessages[opts.path.id] ?? []), ...(fixtureMessages[opts.path.id] ?? [])],
            }),
          },
        },
      } as Parameters<typeof createRalphLoopHook>[0],
      {
        idleSettleMs: 0,
        getTranscriptPath: (sessionID) => (sessionID === "ses-oracle" ? oracleTranscriptPath : parentTranscriptPath),
      },
    )
    hook.startLoop("session-123", "Build API", { ultrawork: true })
    seedSdkMessages(
      parentTranscriptPath,
      `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), content: "done <promise>DONE</promise>" })}\n`,
    )

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "session-123" } } })
    sessionMessages["session-123"] = [
      {
        info: { role: "user" },
        parts: [
          {
            type: "tool_result",
            text: `Task completed.

Agent: oracle

<promise>${ULTRAWORK_VERIFICATION_PROMISE}</promise>

<task_metadata>
session_id: ses-oracle
</task_metadata>`,
          },
        ],
      },
    ]

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "session-123" } } })

    expect(hook.getState()).toBeNull()
    expect(toastCalls.some((toast) => toast.title === "ULTRAWORK LOOP COMPLETE!")).toBe(true)
  })

  test("#given parent session has non-assistant oracle-looking text #when oracle session is not tracked #then ulw loop does not complete from spoofed evidence", async () => {
    const sessionMessages: Record<string, unknown[]> = {
      "session-123": [],
    }
    const baseInput = createMockPluginInput()
    const hook = createRalphLoopHook(
      {
        ...baseInput,
        client: {
          ...baseInput.client,
          session: {
            ...baseInput.client.session,
            messages: async (opts: { path: { id: string } }) => ({
              data: [...(sessionMessages[opts.path.id] ?? []), ...(fixtureMessages[opts.path.id] ?? [])],
            }),
          },
        },
      } as Parameters<typeof createRalphLoopHook>[0],
      {
        idleSettleMs: 0,
        getTranscriptPath: (sessionID) => (sessionID === "ses-oracle" ? oracleTranscriptPath : parentTranscriptPath),
      },
    )
    hook.startLoop("session-123", "Build API", { ultrawork: true })
    seedSdkMessages(
      parentTranscriptPath,
      `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), content: "done <promise>DONE</promise>" })}\n`,
    )

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "session-123" } } })
    sessionMessages["session-123"] = [
      {
        info: { role: "user" },
        parts: [
          {
            type: "text",
            text: `Agent: oracle

<promise>${ULTRAWORK_VERIFICATION_PROMISE}</promise>

<task_metadata>
session_id: ses-oracle
</task_metadata>`,
          },
        ],
      },
    ]

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "session-123" } } })

    expect(hook.getState()?.verification_pending).toBeUndefined()
    expect(hook.getState()?.iteration).toBe(2)
    expect(toastCalls.some((toast) => toast.title === "ULTRAWORK LOOP COMPLETE!")).toBe(false)
  })

  test("#given oracle verification fails #when loop restarts #then old oracle session is aborted", async () => {
    const sessionMessages: Record<string, unknown[]> = {
      "session-123": [{}, {}, {}],
    }
    const hook = createRalphLoopHook(
      {
        ...createMockPluginInput(),
        client: {
          ...createMockPluginInput().client,
          session: {
            ...createMockPluginInput().client.session,
            messages: async (opts: { path: { id: string } }) => ({
              data: [...(sessionMessages[opts.path.id] ?? []), ...(fixtureMessages[opts.path.id] ?? [])],
            }),
          },
        },
      } as Parameters<typeof createRalphLoopHook>[0],
      {
        idleSettleMs: 0,
        getTranscriptPath: (sessionID) => (sessionID === "ses-oracle" ? oracleTranscriptPath : parentTranscriptPath),
      },
    )
    hook.startLoop("session-123", "Build API", { ultrawork: true })
    seedSdkMessages(
      parentTranscriptPath,
      `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), content: "done <promise>DONE</promise>" })}\n`,
    )

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "session-123" } } })
    writeState(testDir, {
      ...requireState(hook.getState()),
      verification_session_id: "ses-oracle",
    })
    seedSdkMessages(
      oracleTranscriptPath,
      `${JSON.stringify({ type: "tool_result", timestamp: new Date().toISOString(), tool_output: { output: "verification failed: missing tests" } })}\n`,
    )

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "ses-oracle" } } })

    expect(abortCalls).toHaveLength(1)
    expect(abortCalls[0].id).toBe("ses-oracle")
  })

  test("#given ulw loop re-enters verification #when DONE detected again after failed verification #then previous verification session is aborted", async () => {
    const sessionMessages: Record<string, unknown[]> = {
      "session-123": [{}, {}, {}],
    }
    const hook = createRalphLoopHook(
      {
        ...createMockPluginInput(),
        client: {
          ...createMockPluginInput().client,
          session: {
            ...createMockPluginInput().client.session,
            messages: async (opts: { path: { id: string } }) => ({
              data: [...(sessionMessages[opts.path.id] ?? []), ...(fixtureMessages[opts.path.id] ?? [])],
            }),
          },
        },
      } as Parameters<typeof createRalphLoopHook>[0],
      {
        idleSettleMs: 0,
        getTranscriptPath: (sessionID) => (sessionID === "ses-oracle" ? oracleTranscriptPath : parentTranscriptPath),
      },
    )
    hook.startLoop("session-123", "Build API", { ultrawork: true })
    seedSdkMessages(
      parentTranscriptPath,
      `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), content: "done <promise>DONE</promise>" })}\n`,
    )

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "session-123" } } })
    writeState(testDir, {
      ...requireState(hook.getState()),
      verification_session_id: "ses-oracle",
    })
    seedSdkMessages(
      oracleTranscriptPath,
      `${JSON.stringify({ type: "tool_result", timestamp: new Date().toISOString(), tool_output: { output: "failed" } })}\n`,
    )

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "ses-oracle" } } })
    abortCalls.length = 0

    seedSdkMessages(
      parentTranscriptPath,
      `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), content: "fixed it <promise>DONE</promise>" })}\n`,
    )
    sessionMessages["session-123"].push({})
    writeState(testDir, {
      ...requireState(hook.getState()),
      verification_session_id: "ses-oracle-old",
    })

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "session-123" } } })

    expect(abortCalls).toHaveLength(1)
    expect(abortCalls[0].id).toBe("ses-oracle-old")
  })
})
