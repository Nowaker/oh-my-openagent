import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import type { PluginInput } from "@opencode-ai/plugin"
import { createOpencodeClient } from "@opencode-ai/sdk"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createBoulderState, writeBoulderState } from "../../features/boulder-state"
import { registerAgentName } from "../../features/claude-code-session-state"
import { OwnerWorkAdmissionError, type ReserveOwnerWork } from "../../features/running-jobs/owner-idle"
import { awaitWithinTestBudget } from "../../../../../test-support/test-deadline"
import { AtlasLifecycleStore } from "./atlas-lifecycle-store"
import { scheduleRetry } from "./idle-continuation"
import type { AtlasHookOptions, AtlasRetryScheduler } from "./types"

describe("scheduleRetry", () => {
  const sessionID = "session-main-1"
  const originalDateNow = Date.now
  const capturedTimers = new Map<number, () => Promise<void>>()
  let testDirectory = ""
  let nextTimerId = 1000
  let lifecycle: AtlasLifecycleStore
  const retryScheduler: AtlasRetryScheduler = (callback) => {
    const timerId = nextTimerId
    nextTimerId += 1
    capturedTimers.set(timerId, callback)
    return {
      cancel: () => {
        capturedTimers.delete(timerId)
      },
    }
  }

  beforeEach(() => {
    lifecycle = new AtlasLifecycleStore()
    testDirectory = mkdtempSync(join(tmpdir(), "atlas-idle-continuation-"))
    capturedTimers.clear()
    nextTimerId = 1000
    Date.now = () => 10_000
  })

  afterEach(() => {
    lifecycle.dispose()
    Date.now = originalDateNow
    rmSync(testDirectory, { recursive: true, force: true })
  })

  function captureTimer(timerID: number) {
    const timer = capturedTimers.get(timerID)
    if (!timer) throw new Error(`Expected retry timer ${timerID}`)
    return timer
  }

  function fireTimer(timerID: number): Promise<void> {
    const callback = captureTimer(timerID)
    capturedTimers.delete(timerID)
    return callback()
  }

  function createOwner() {
    let holds = 0
    let idleTransitions = 0
    const reserveOwnerWork: ReserveOwnerWork = () => {
      holds++
      return {
        [Symbol.dispose]() {
          holds--
          if (holds === 0) idleTransitions++
        },
      }
    }
    return { reserveOwnerWork, holds: () => holds, idleTransitions: () => idleTransitions }
  }

  function startRetry(fixture: {
    readonly options: Partial<AtlasHookOptions>
    readonly onPrompt?: () => Promise<Response>
    readonly plan?: string
  }) {
    const {
      options: overrides,
      plan = "## TODOs\n- [ ] 1. Parse input\n",
      onPrompt = async () => {
        throw new Error("Unexpected continuation dispatch")
      },
    } = fixture
    const planPath = join(testDirectory, "plan.md")
    writeFileSync(planPath, plan)
    writeBoulderState(testDirectory, createBoulderState(planPath, sessionID, "atlas"))
    registerAgentName("atlas")
    const ctx: PluginInput = {
      directory: testDirectory,
      worktree: testDirectory,
      project: { id: "atlas-retry", worktree: testDirectory, time: { created: 0 } },
      experimental_workspace: { register: () => {} },
      serverUrl: new URL("http://localhost"),
      $: Bun.$,
      client: createOpencodeClient({
        baseUrl: "http://localhost",
        fetch: async (request) => {
          const { pathname } = new URL(request.url)
          if (pathname.endsWith("/prompt_async")) return onPrompt()
          if (pathname.endsWith("/message")) return Response.json([])
          return Response.json({})
        },
      }),
    }
    const sessionState = lifecycle.getOrCreateState(sessionID)
    const options = { directory: testDirectory, retryScheduler, ...overrides }
    scheduleRetry({ ctx, sessionID, sessionState, options })
    return { ctx, sessionID, sessionState, options }
  }

  test("keeps the owner busy from timer registration through background rearm and awaited injection", async () => {
    // given
    const owner = createOwner()
    const promptStarted = Promise.withResolvers<void>()
    const finishPrompt = Promise.withResolvers<Response>()
    let backgroundRunning = true
    const holdsAtRegistration: number[] = []
    startRetry({
      options: {
        reserveOwnerWork: owner.reserveOwnerWork,
        retryScheduler: (callback, delayMs) => {
          holdsAtRegistration.push(owner.holds())
          return retryScheduler(callback, delayMs)
        },
        backgroundManager: {
          getTasksByParentSession: () => (backgroundRunning ? [{ status: "running" }] : []),
        },
      },
      onPrompt: () => {
        promptStarted.resolve()
        return finishPrompt.promise
      },
    })

    // when
    await fireTimer(1000)
    backgroundRunning = false
    const retry = fireTimer(1001)
    try {
      await awaitWithinTestBudget(
        Promise.race([
          promptStarted.promise,
          retry.then(() => {
            throw new Error("Retry settled before reaching prompt dispatch")
          }),
        ]),
        "Atlas retry prompt dispatch",
      )
      lifecycle.dispose()

      // then
      expect(holdsAtRegistration).toEqual([1, 2])
      expect(owner.holds()).toBe(2)
      expect(owner.idleTransitions()).toBe(0)
    } finally {
      finishPrompt.resolve(new Response(null, { status: 204 }))
      await retry
    }
    expect(owner.holds()).toBe(0)
  })

  test("cancels an unstarted retry on disposal and ignores a stale callback after cancellation", async () => {
    // given
    const owner = createOwner()
    const getTasksByParentSession = mock(() => [{ status: "running" }])
    const retry = startRetry({
      options: { reserveOwnerWork: owner.reserveOwnerWork, backgroundManager: { getTasksByParentSession } },
    })
    const staleCallback = captureTimer(1000)
    const pending = retry.sessionState.pendingRetryTimer
    if (!pending) throw new Error("Expected pending retry")

    // when
    pending.cancel()
    scheduleRetry(retry)
    await staleCallback()
    lifecycle.dispose()

    // then
    expect(getTasksByParentSession).not.toHaveBeenCalled()
    expect(capturedTimers.size).toBe(0)
    expect(owner.holds()).toBe(0)
    expect(owner.idleTransitions()).toBe(2)
  })

  test.each(["held", "closed"] as const)("%s owner admission refuses before scheduling or changing retry state", (kind) => {
    // when
    const { sessionState } = startRetry({
      options: {
        reserveOwnerWork: () => {
          throw new OwnerWorkAdmissionError(kind)
        },
      },
    })

    // then
    expect(capturedTimers.size).toBe(0)
    expect(sessionState).toEqual({ lifecycleActive: true, promptFailureCount: 0 })
  })

  test("does not send or count a retry failure if dispatch admission closes after timer admission", async () => {
    const owner = createOwner()
    const dispatch = mock(async () => new Response(null, { status: 204 }))
    let admissionClosed = false
    const { sessionState } = startRetry({
      options: {
        reserveOwnerWork: () => {
          if (admissionClosed) throw new OwnerWorkAdmissionError("closed")
          return owner.reserveOwnerWork()
        },
      },
      onPrompt: dispatch,
    })

    admissionClosed = true
    await fireTimer(1000)

    expect(dispatch).not.toHaveBeenCalled()
    expect(sessionState.promptFailureCount).toBe(0)
    expect(capturedTimers.size).toBe(0)
    expect(owner.holds()).toBe(0)
  })

  test("#given retry timer callback throws #when retry fires #then failure is recorded and retry is rearmed", async () => {
    // given
    const { sessionState } = startRetry({
      options: {
        backgroundManager: {
          getTasksByParentSession: () => {
            throw new Error("background status unavailable")
          },
        },
      },
    })

    // when
    await fireTimer(1000)

    // then
    expect(sessionState.promptFailureCount).toBe(1)
    expect(sessionState.lastFailureAt).toBe(10_000)
    expect(sessionState.pendingRetryTimer).toBeDefined()
    expect(capturedTimers.has(1001)).toBe(true)
  })

  test("#given the active plan has no countable tasks #when a pending retry fires #then it stops without re-arming", async () => {
    // given
    const promptAsync = mock(async () => new Response(null, { status: 204 }))
    const { sessionState } = startRetry({
      plan: "# Plan\nProse only, no checkboxes.\n",
      onPrompt: promptAsync,
      options: {
        backgroundManager: {
          getTasksByParentSession: () => {
            throw new Error("background status unavailable")
          },
        },
      },
    })

    // when
    await fireTimer(1000)

    // then
    expect(promptAsync).not.toHaveBeenCalled()
    expect(sessionState.promptFailureCount).toBe(0)
    expect(sessionState.pendingRetryTimer).toBeUndefined()
    expect(capturedTimers.has(1001)).toBe(false)
  })
})
