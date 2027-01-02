/// <reference types="bun-types" />

import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { describe, test, expect, mock } from "bun:test"
import { getActiveReservation } from "@oh-my-opencode/utils/prompt-async-gate/reservations"
import { createInternalAgentTextPart } from "../../shared/internal-initiator-marker"
import { registerPromptOriginClient } from "../../shared/prompt-origin"

type ExecuteSync = typeof import("./sync-executor").executeSync

type PromptAsyncInput = {
  path: { id: string }
  body: {
    agent: string
    tools: Record<string, boolean>
    parts: Array<{ type: string; text: string }>
    model?: { providerID: string; modelID: string }
    variant?: string
    temperature?: number
    topP?: number
    maxOutputTokens?: number
    options?: Record<string, unknown>
  }
}

type ToolContext = {
  sessionID: string
  messageID: string
  agent: string
  abort: AbortSignal
  metadata: ReturnType<typeof mock>
}

type Dependencies = {
  createOrGetSession: ReturnType<typeof mock>
  waitForCompletion: ReturnType<typeof mock>
  processMessages: ReturnType<typeof mock>
  setSessionFallbackChain: ReturnType<typeof mock>
  clearSessionFallbackChain: ReturnType<typeof mock>
}

async function importExecuteSync(): Promise<ExecuteSync> {
  const module = await import("./sync-executor")
  return module.executeSync
}

function createDependencies(overrides?: Partial<Dependencies>): Dependencies {
  return {
    createOrGetSession: mock(async () => ({ sessionID: "ses-test-123", isNew: true })),
    waitForCompletion: mock(async () => {}),
    processMessages: mock(async () => "agent response"),
    setSessionFallbackChain: mock(() => {}),
    clearSessionFallbackChain: mock(() => {}),
    ...overrides,
  }
}

function createPromptAsyncRecorder(implementation?: (input: PromptAsyncInput) => Promise<unknown>) {
  let capturedInput: PromptAsyncInput | undefined

  const promptAsync = mock(async (input: PromptAsyncInput) => {
    capturedInput = input
    if (implementation) {
      return implementation(input)
    }

    return { data: {} }
  })

  return {
    promptAsync,
    getCapturedInput(): PromptAsyncInput | undefined {
      return capturedInput
    },
  }
}

function createToolContext(): ToolContext {
  return {
    sessionID: "parent-session",
    messageID: "msg-1",
    agent: "sisyphus",
    abort: new AbortController().signal,
    metadata: mock(async () => {}),
  }
}

function createContext(promptAsync: ReturnType<typeof mock>, status?: () => Promise<unknown>) {
  return {
    client: {
      session: {
        prompt: promptAsync,
        promptAsync,
        ...(status ? { status } : {}),
      },
    },
  }
}

describe("executeSync", () => {
  test("#given a foreground handoff #when the wait hands off #then the child is adopted, not aborted, and its notice will report", async () => {
    //#given
    const executeSync = await importExecuteSync()
    const adoptCalls: Array<Record<string, unknown>> = []
    const manager = {
      adoptForegroundSession: async (input: Record<string, unknown>) => {
        adoptCalls.push(input)
        return { id: "bg_adopted", wake: input.wake }
      },
    }
    const deps = {
      ...createDependencies({ waitForCompletion: mock(async () => "handed-off") }),
      handoff: { manager: manager as never, ms: 1 },
    }
    const recorder = createPromptAsyncRecorder()
    const abort = mock(async () => ({}))
    const context = createContext(recorder.promptAsync) as { client: { session: Record<string, unknown> } }
    context.client.session.abort = abort

    //#when
    const result = await executeSync(
      { subagent_type: "explore", description: "long look", prompt: "dig", run_in_background: false },
      createToolContext(),
      context as never,
      deps,
    )

    //#then
    expect(adoptCalls).toHaveLength(1)
    expect(adoptCalls[0]).toMatchObject({
      sessionId: "ses-test-123",
      parentSessionId: "parent-session",
    })
    expect(result).toContain("background_task_id: bg_adopted")
    expect(abort).not.toHaveBeenCalled()
    expect(deps.processMessages).not.toHaveBeenCalled()
  })

  test("#given a foreground handoff #when the child's prompt is still running at the threshold #then the child is adopted without waiting for the prompt", async () => {
    //#given
    const executeSync = await importExecuteSync()
    const adoptCalls: Array<Record<string, unknown>> = []
    const manager = {
      adoptForegroundSession: async (input: Record<string, unknown>) => {
        adoptCalls.push(input)
        return { id: "bg_adopted", wake: input.wake }
      },
    }
    const deps = {
      ...createDependencies(),
      handoff: { manager: manager as never, ms: 50 },
    }
    let finishTurn: (() => void) | undefined
    const turnFinished = new Promise<void>((resolve) => {
      finishTurn = resolve
    })
    const recorder = createPromptAsyncRecorder(async () => {
      await turnFinished
      return { data: {} }
    })
    const abort = mock(async () => ({}))
    const context = createContext(recorder.promptAsync) as { client: { session: Record<string, unknown> } }
    context.client.session.abort = abort

    try {
      //#when
      const result = await executeSync(
        { subagent_type: "explore", description: "long look", prompt: "dig", run_in_background: false },
        createToolContext(),
        context as never,
        deps,
      )

      //#then
      expect(adoptCalls).toHaveLength(1)
      expect(adoptCalls[0]).toMatchObject({ sessionId: "ses-test-123", parentSessionId: "parent-session" })
      expect(result).toContain("moved to the background")
      expect(deps.waitForCompletion).not.toHaveBeenCalled()
      expect(abort).not.toHaveBeenCalled()
    } finally {
      finishTurn?.()
    }
  })

  describe("#given a prompt that blocks for the child's whole turn", () => {
    /** Runs the call against a prompt that never returns, and records what happens to the child. */
    async function callBlocked(input: { limitMs: number; managed?: boolean; isNew?: boolean; abort?: AbortController; abortDuring?: "gate" | "prompt"; stuckGate?: boolean }) {
      const executeSync = await importExecuteSync()
      // The prompt never settles, so its session stays reserved and must not be used twice.
      const sessionID = `ses-blocked-${crypto.randomUUID()}`
      const adopted: string[] = []
      const stopped: string[] = []
      let prompting = false
      const gate = Promise.withResolvers<void>()
      if (!input.stuckGate) gate.resolve()
      const manager = {
        adoptForegroundSession: async ({ sessionId, wake }: { sessionId: string; wake: string }) => {
          adopted.push(sessionId)
          return { id: "bg_adopted", wake }
        },
      }
      const { waitForCompletion } = await import("./completion-poller")
      const session = {
        prompt: () => {
          prompting = true
          if (input.abortDuring !== "gate") input.abort?.abort()
          return new Promise(() => {})
        },
        abort: async ({ path }: { path: { id: string } }) => {
          stopped.push(path.id)
          return {}
        },
        status: async () => {
          if (input.abortDuring === "gate") input.abort?.abort()
          await gate.promise
          return { data: prompting ? { [sessionID]: { type: "busy" } } : {} }
        },
        messages: async () => ({ data: [] }),
      }
      const result = await executeSync(
        { subagent_type: "explore", description: "long look", prompt: "dig", run_in_background: false },
        { ...createToolContext(), ...(input.abort ? { abort: input.abort.signal } : {}) },
        unsafeTestValue({ client: { session } }),
        {
          ...createDependencies({
            createOrGetSession: mock(async () => ({ sessionID, isNew: input.isNew ?? true })),
          }),
          waitForCompletion,
          waitLimitMs: input.limitMs,
          ...(input.managed === false ? {} : { handoff: { manager: unsafeTestValue(manager), ms: undefined } }),
        },
      ).catch((error: Error) => `threw: ${error.message}`)
      // The gate goes on after the call has answered, and lets go of the session once it has decided.
      gate.resolve()
      while ((input.abortDuring === "gate" || input.stuckGate) && getActiveReservation(sessionID)) await new Promise(setImmediate)
      return { result, adopted, stopped, sessionID, prompting }
    }

    test("#when the wait's limit passes #then the child moves to the background, without foregroundHandoffMs", async () => {
      const { result, adopted, stopped, sessionID } = await callBlocked({ limitMs: 5 })
      expect(result).toContain("moved to the background")
      expect(adopted).toEqual([sessionID])
      expect(stopped).toEqual([])
    })

    test("#when the limit passes and there is no background manager #then the call ends with an error", async () => {
      const { result, sessionID } = await callBlocked({ limitMs: 5, managed: false })
      expect(result).toContain(`threw: The child ${sessionID} did not finish`)
    })

    test("#when the limit passes before the gate lets the prompt go #then nothing is sent or taken over, and the call says so", async () => {
      const { result, adopted, prompting } = await callBlocked({ limitMs: 5, stuckGate: true })
      expect(result).toContain("Nothing was started")
      expect(prompting).toBe(false)
      expect(adopted).toEqual([])
    })

    test.each([true, false])("#when the call is aborted #then the child is stopped (created for the call: %s)", async (isNew) => {
      const { result, adopted, stopped, sessionID } = await callBlocked({ limitMs: 0, isNew, abort: new AbortController() })
      expect(result).toContain("Task aborted.")
      expect(adopted).toEqual([])
      expect(stopped).toEqual([sessionID])
    })

    test("#when the call is aborted while the gate still checks a used child #then nothing is sent and the child is left alone", async () => {
      const abort = new AbortController()
      const { result, stopped, prompting } = await callBlocked({ limitMs: 0, isNew: false, abort, abortDuring: "gate" })
      expect(result).toContain("aborted before its prompt was sent")
      expect(prompting).toBe(false)
      expect(stopped).toEqual([])
    })
  })

  test("sends sync prompt with question and task tools disabled", async () => {
    //#given
    const executeSync = await importExecuteSync()
    const deps = createDependencies()
    const toolContext = createToolContext()
    const recorder = createPromptAsyncRecorder()
    const args = {
      subagent_type: "explore",
      description: "test task",
      prompt: "find something",
      run_in_background: false,
    }

    //#when
    await executeSync(args, toolContext, createContext(recorder.promptAsync) as never, deps)

    //#then
    const promptInput = recorder.getCapturedInput()
    expect(promptInput).toBeDefined()
    expect(promptInput?.path.id).toBe("ses-test-123")
    expect(promptInput?.body.agent).toBe("explore")
    expect(promptInput?.body.tools.question).toBe(false)
    expect(promptInput?.body.tools.task).toBe(false)
    expect(promptInput?.body.parts).toEqual([createInternalAgentTextPart("find something")])
  })

  test.each([
    ["a new child stores its model as its own", true, undefined],
    ["a continued child takes its route for this turn only", false, { agent: "explore", model: { providerID: "openai", modelID: "gpt-6-luna-fast" }, variant: "high" }],
  ])("%s", async (_what, isNew, promptOptions) => {
    const executeSync = await importExecuteSync()
    const recorder = createPromptAsyncRecorder()
    const context = createContext(recorder.promptAsync)
    Object.assign(context.client.session, { messages: async () => ({ data: [] }), status: async () => ({ data: {} }) })
    registerPromptOriginClient(context.client)
    await executeSync(
      { subagent_type: "explore", description: "route", prompt: "dig", run_in_background: false },
      createToolContext(),
      context as never,
      createDependencies({ createOrGetSession: mock(async () => ({ sessionID: `ses-route-${isNew}`, isNew })) }),
      undefined,
      undefined,
      { providerID: "openai", modelID: "gpt-6-luna-fast", variant: "high" },
    )
    // Either way OMO's hooks and the engine can tell it from a person's words.
    const own = isNew ? createInternalAgentTextPart("dig") : { type: "text", text: "dig", metadata: { omoInternal: true } }
    expect(recorder.getCapturedInput()?.body.parts).toEqual([own])
    expect((recorder.getCapturedInput()?.body as { promptOptions?: unknown }).promptOptions).toEqual(promptOptions)
  })

  test("removes invisible agent characters before sending the sync prompt", async () => {
    //#given
    const executeSync = await importExecuteSync()
    const deps = createDependencies()
    const toolContext = createToolContext()
    const recorder = createPromptAsyncRecorder()
    const args = {
      subagent_type: "\u200BSisyphus\u200B - Ultraworker",
      description: "test task",
      prompt: "find something",
      run_in_background: false,
    }

    //#when
    await executeSync(args, toolContext, createContext(recorder.promptAsync) as never, deps)

    //#then
    const promptInput = recorder.getCapturedInput()
    expect(promptInput?.body.agent).toBe("Sisyphus - ultraworker")
  })

  test("#given subagent_type is the lowercase config key 'hephaestus' #when executeSync runs #then prompt receives the registered display name 'Hephaestus - Deep Agent'", async () => {
    //#given
    const executeSync = await importExecuteSync()
    const deps = createDependencies()
    const toolContext = createToolContext()
    const recorder = createPromptAsyncRecorder()
    const args = {
      subagent_type: "hephaestus",
      description: "task",
      prompt: "do the thing",
      run_in_background: false,
    }

    //#when
    await executeSync(args, toolContext, createContext(recorder.promptAsync) as never, deps)

    //#then — SDK rejects raw config keys with UnknownError; the dispatch must translate
    const promptInput = recorder.getCapturedInput()
    expect(promptInput?.body.agent).toBe("Hephaestus - Deep Agent")
  })

  test("#given subagent_type is the lowercase config key 'sisyphus-junior' #when executeSync runs #then prompt receives the registered display name 'Sisyphus-Junior'", async () => {
    //#given
    const executeSync = await importExecuteSync()
    const deps = createDependencies()
    const toolContext = createToolContext()
    const recorder = createPromptAsyncRecorder()
    const args = {
      subagent_type: "sisyphus-junior",
      description: "task",
      prompt: "do the thing",
      run_in_background: false,
    }

    //#when
    await executeSync(args, toolContext, createContext(recorder.promptAsync) as never, deps)

    //#then
    const promptInput = recorder.getCapturedInput()
    expect(promptInput?.body.agent).toBe("Sisyphus-Junior")
  })

  test("#given subagent_type is already a display name like 'explore' (config key == display name) #when executeSync runs #then prompt receives 'explore' unchanged", async () => {
    //#given a same-keyed agent must not be double-translated
    const executeSync = await importExecuteSync()
    const deps = createDependencies()
    const toolContext = createToolContext()
    const recorder = createPromptAsyncRecorder()
    const args = {
      subagent_type: "explore",
      description: "task",
      prompt: "do the thing",
      run_in_background: false,
    }

    //#when
    await executeSync(args, toolContext, createContext(recorder.promptAsync) as never, deps)

    //#then
    const promptInput = recorder.getCapturedInput()
    expect(promptInput?.body.agent).toBe("explore")
  })

  test("returns processed response with task metadata footer", async () => {
    //#given
    const executeSync = await importExecuteSync()
    const deps = createDependencies({
      createOrGetSession: mock(async () => ({ sessionID: "ses-test-456", isNew: true })),
      processMessages: mock(async () => "final answer"),
    })
    const toolContext = createToolContext()
    const recorder = createPromptAsyncRecorder()
    const args = {
      subagent_type: "librarian",
      description: "search docs",
      prompt: "find docs",
      run_in_background: false,
    }

    //#when
    const result = await executeSync(args, toolContext, createContext(recorder.promptAsync) as never, deps)

    //#then
    expect(result).toContain("final answer")
    expect(result).toContain("<task_metadata>")
    expect(result).toContain("session_id: ses-test-456")
    expect(result).toContain("</task_metadata>")
    expect(deps.waitForCompletion).toHaveBeenCalledWith(
      "ses-test-456",
      toolContext,
      expect.objectContaining({ client: expect.anything() }),
      expect.any(Number),
      undefined,
      undefined,
    )
  })

  test("#given the wait ends because the child stopped mid-turn #when executeSync returns #then its result differs from a completed one and still carries the text and the session", async () => {
    // given
    const executeSync = await importExecuteSync()
    const run = (sessionID: string, waited: string) =>
      executeSync(
        { subagent_type: "librarian", description: "search docs", prompt: "find docs", run_in_background: false },
        createToolContext(),
        createContext(createPromptAsyncRecorder().promptAsync) as never,
        createDependencies({
          createOrGetSession: mock(async () => ({ sessionID, isNew: true })),
          waitForCompletion: mock(async () => waited),
        }),
      )

    // when
    const completed = await run("ses-stop-a", "completed")
    const stopped = await run("ses-stop-b", "stopped-mid-turn")

    // then
    expect(stopped.replaceAll("ses-stop-b", "ses-stop-a")).not.toBe(completed)
    expect(stopped).toContain("agent response")
    expect(stopped).toContain("session_id: ses-stop-b")
  })

  test("#given a stopped child that only has an unanswered prompt #when executeSync returns #then it gives the stopped answer with the session instead of throwing", async () => {
    // given
    const executeSync = await importExecuteSync()
    const sessionID = "ses-stop-unanswered"
    const { client } = createContext(createPromptAsyncRecorder().promptAsync)
    const prompt = { info: { id: "msg_1", role: "user", sessionID, time: { created: 1 } }, parts: [{ type: "text", text: "find docs" }] }

    // when
    const result = await executeSync(
      { subagent_type: "librarian", description: "search docs", prompt: "find docs", run_in_background: false },
      createToolContext(),
      unsafeTestValue({ client: { session: { ...client.session, messages: async () => ({ data: [prompt] }) } } }),
      {
        ...createDependencies({ createOrGetSession: mock(async () => ({ sessionID, isNew: true })) }),
        waitForCompletion: async () => "stopped-mid-turn",
        processMessages: (await import("./message-processor")).processMessages,
      },
    )

    // then
    expect(result).toContain(`session_id: ${sessionID}`)
    expect(result.split(sessionID)).toHaveLength(3)
  })

  test("returns the completed child reply when OpenCode rejects the history read", async () => {
    // given
    const executeSync = await importExecuteSync()
    const sessionID = "ses-sync-history-rejected"
    const answer = "The child found the matching files."
    let replied = false
    let readsBeforePrompt = 0
    const recorder = createPromptAsyncRecorder(async () => {
      replied = true
      return { data: {
        info: { role: "assistant", sessionID, id: "msg-child-reply", time: { created: 1, completed: 2 } },
        parts: [{ type: "text", text: answer }],
      } }
    })
    const baseContext = createContext(recorder.promptAsync, async () => ({ data: {} }))
    const ctx = {
      client: {
        session: {
          ...baseContext.client.session,
          messages: async () => {
            if (!replied) readsBeforePrompt++
            return replied ? { error: { name: "BadRequest" } } : { data: [] }
          },
        },
      },
    }
    const realNow = Date.now
    const now = realNow()
    try {
      // when
      const result = await executeSync(
        { subagent_type: "explore", description: "lookup", prompt: "Find matching files", run_in_background: false },
        createToolContext(),
        unsafeTestValue(ctx),
        {
          ...createDependencies({ createOrGetSession: mock(async () => ({ sessionID, isNew: true })) }),
          waitForCompletion: async (...args) => {
            const { waitForCompletion } = await import("./completion-poller")
            let pollClockReads = 0
            Date.now = () => now + (pollClockReads++ < 2 ? 0 : 30_000)
            return waitForCompletion(...args)
          },
          processMessages: (await import("./message-processor")).processMessages,
        },
      )

      // then
      expect(result).toBe(`${answer}\n\n<task_metadata>\nsession_id: ${sessionID}\n</task_metadata>`)
      // A child created for the call has no history to check before its first prompt.
      expect(readsBeforePrompt).toBe(0)
    } finally {
      Date.now = realNow
    }
  })

  test("#given a reused child whose history cannot be read #when the call prompts it #then nothing is sent and the call reports the unread history", async () => {
    // given
    const executeSync = await importExecuteSync()
    const sessionID = "ses-sync-reused-history-rejected"
    const recorder = createPromptAsyncRecorder()
    const baseContext = createContext(recorder.promptAsync, async () => ({ data: {} }))
    const ctx = {
      client: { session: { ...baseContext.client.session, messages: async () => ({ error: { name: "BadRequest" } }) } },
    }

    // when
    const result = await executeSync(
      { subagent_type: "explore", description: "lookup", prompt: "Find matching files", run_in_background: false },
      createToolContext(),
      unsafeTestValue(ctx),
      createDependencies({ createOrGetSession: mock(async () => ({ sessionID, isNew: false })) }),
    )

    // then
    expect(recorder.promptAsync).not.toHaveBeenCalled()
    expect(result).toContain("history-unknown")
  })

  test("#given a child used again after a restart, with an old answer #when the call returns #then it carries the new answer, not the old one", async () => {
    // given
    const executeSync = await importExecuteSync()
    const sessionID = "ses-sync-reused-after-restart"
    const turn = (index: number, prompt: string, answer: string) => [
      { info: { id: `msg_${index}`, role: "user", sessionID, time: { created: index } }, parts: [{ type: "text", text: prompt }] },
      {
        info: { id: `msg_${index + 1}`, role: "assistant", sessionID, parentID: `msg_${index}`, finish: "stop", time: { created: index + 1, completed: index + 1 } },
        parts: [{ type: "text", text: answer }],
      },
    ]
    const history: unknown[] = turn(1, "First question", "The old answer")
    const recorder = createPromptAsyncRecorder(async () => {
      history.push(...turn(3, "Second question", "The new answer"))
      return { data: {} }
    })
    const baseContext = createContext(recorder.promptAsync, async () => ({ data: {} }))
    const ctx = { client: { session: { ...baseContext.client.session, messages: async () => ({ data: [...history] }) } } }

    // when
    const result = await executeSync(
      { subagent_type: "explore", description: "lookup", prompt: "Second question", run_in_background: false },
      createToolContext(),
      unsafeTestValue(ctx),
      {
        ...createDependencies({ createOrGetSession: mock(async () => ({ sessionID, isNew: false })) }),
        waitForCompletion: async () => "completed",
        processMessages: (await import("./message-processor")).processMessages,
      },
    )

    // then
    expect(result).toContain("The new answer")
    expect(result).not.toContain("The old answer")
  })

  test("forwards delegated model tuning params in the sync prompt body", async () => {
    //#given
    const executeSync = await importExecuteSync()
    const deps = createDependencies()
    const toolContext = createToolContext()
    const recorder = createPromptAsyncRecorder()
    const args = {
      subagent_type: "explore",
      description: "test task",
      prompt: "find something",
      run_in_background: false,
    }
    const model = {
      providerID: "openai",
      modelID: "gpt-5.4",
      variant: "high",
      temperature: 0.12,
      top_p: 0.34,
      maxTokens: 5678,
      reasoningEffort: "medium",
      thinking: { type: "disabled" as const },
    }

    //#when
    await executeSync(
      args,
      toolContext,
      createContext(recorder.promptAsync) as never,
      deps,
      undefined,
      undefined,
      model,
    )

    //#then
    const promptInput = recorder.getCapturedInput()
    expect(promptInput?.body.model).toEqual({
      providerID: "openai",
      modelID: "gpt-5.4",
    })
    expect(promptInput?.body.variant).toBe("high")
    expect(promptInput?.body.temperature).toBe(0.12)
    expect(promptInput?.body.topP).toBe(0.34)
    expect(promptInput?.body.options).toEqual({
      reasoningEffort: "medium",
      thinking: { type: "disabled" },
    })
    expect(promptInput?.body.maxOutputTokens).toBe(5678)
  })

  test("records metadata with description and created session id", async () => {
    //#given
    const executeSync = await importExecuteSync()
    const deps = createDependencies({
      createOrGetSession: mock(async () => ({ sessionID: "ses-metadata", isNew: true })),
    })
    const toolContext = createToolContext()
    const recorder = createPromptAsyncRecorder()
    const args = {
      subagent_type: "explore",
      description: "metadata title",
      prompt: "collect evidence",
      run_in_background: false,
    }

    //#when
    await executeSync(args, toolContext, createContext(recorder.promptAsync) as never, deps)

    //#then
    expect(toolContext.metadata).toHaveBeenCalledWith({
      title: "metadata title",
      metadata: { sessionId: "ses-metadata" },
    })
  })

  test("applies fallback chain to sync sessions before completion polling", async () => {
    //#given
    const executeSync = await importExecuteSync()
    const deps = createDependencies({
      createOrGetSession: mock(async () => ({ sessionID: "ses-fallback", isNew: true })),
    })
    const toolContext = createToolContext()
    const recorder = createPromptAsyncRecorder()
    const args = {
      subagent_type: "explore",
      description: "test task",
      prompt: "find something",
      run_in_background: false,
    }
    const fallbackChain = [
      { providers: ["quotio"], model: "kimi-k2.5", variant: undefined },
      { providers: ["openai"], model: "gpt-5.5", variant: "high" },
    ]

    //#when
    await executeSync(args, toolContext, createContext(recorder.promptAsync) as never, deps, fallbackChain)

    //#then
    expect(deps.setSessionFallbackChain).toHaveBeenCalledWith("ses-fallback", fallbackChain)
  })

  test("registers child-session bootstrap and tracked prompt state before sync prompt dispatch", async () => {
    //#given
    const executeSync = await importExecuteSync()
    const { _resetForTesting, getSessionAgent } = require("../../features/claude-code-session-state")
    const {
      clearAllDelegatedChildSessionBootstrap,
      getDelegatedChildSessionBootstrap,
    } = require("../../shared/delegated-child-session-bootstrap")
    const { clearSessionTools, getSessionTools } = require("../../shared/session-tools-store")
    const deps = createDependencies({
      createOrGetSession: mock(async () => ({ sessionID: "ses-call-bootstrap", isNew: true })),
    })
    const toolContext = createToolContext()
    const observed: Array<{
      agent: string | undefined
      tools: Record<string, boolean> | undefined
      bootstrap: ReturnType<typeof getDelegatedChildSessionBootstrap>
    }> = []
    const recorder = createPromptAsyncRecorder(async () => {
      observed.push({
        agent: getSessionAgent("ses-call-bootstrap"),
        tools: getSessionTools("ses-call-bootstrap"),
        bootstrap: getDelegatedChildSessionBootstrap("ses-call-bootstrap"),
      })
      return { data: {} }
    })
    const args = {
      subagent_type: "explore",
      description: "bootstrap state",
      prompt: "collect bootstrap evidence",
      run_in_background: false,
    }
    const fallbackChain = [{ providers: ["openai"], model: "gpt-5.4", variant: "high" }]

    try {
      //#when
      await executeSync(args, toolContext, createContext(recorder.promptAsync) as never, deps, fallbackChain)

      //#then
      expect(observed[0]?.agent).toBe("explore")
      expect(observed[0]?.tools?.question).toBe(false)
      expect(observed[0]?.tools?.task).toBe(false)
      expect(observed[0]?.bootstrap?.retryParts[0]?.text).toContain("collect bootstrap evidence")
      expect(observed[0]?.bootstrap?.tools?.question).toBe(false)
      expect(observed[0]?.bootstrap?.fallbackChain?.[0]?.model).toBe("gpt-5.4")
      expect(getDelegatedChildSessionBootstrap("ses-call-bootstrap")).toBeUndefined()
      // session-agent state for a sync session we created must be cleared after dispatch
      expect(getSessionAgent("ses-call-bootstrap")).toBeUndefined()
    } finally {
      clearAllDelegatedChildSessionBootstrap()
      clearSessionTools()
      _resetForTesting()
    }
  })

  test("returns dedicated agent-not-found error with task metadata", async () => {
    //#given
    const executeSync = await importExecuteSync()
    const deps = createDependencies({
      createOrGetSession: mock(async () => ({ sessionID: "ses-missing-agent", isNew: true })),
    })
    const toolContext = createToolContext()
    const recorder = createPromptAsyncRecorder(async () => {
      throw new Error("agent.name is undefined")
    })
    const args = {
      subagent_type: "explore",
      description: "missing agent",
      prompt: "find something",
      run_in_background: false,
    }

    //#when
    const result = await executeSync(args, toolContext, createContext(recorder.promptAsync) as never, deps)

    //#then
    expect(result).toContain('Error: Agent "explore" not found')
    expect(result).toContain("session_id: ses-missing-agent")
    expect(deps.waitForCompletion).not.toHaveBeenCalled()
    expect(deps.processMessages).not.toHaveBeenCalled()
  })

  test("strips invisible sort prefixes before sending sync prompts", async () => {
    //#given
    const executeSync = await importExecuteSync()
    const deps = createDependencies()
    const toolContext = createToolContext()
    const recorder = createPromptAsyncRecorder()
    const args = {
      subagent_type: "\u200BSisyphus - Ultraworker",
      description: "prefixed agent",
      prompt: "find something",
      run_in_background: false,
    }

    //#when
    await executeSync(args, toolContext, createContext(recorder.promptAsync) as never, deps)

    //#then
    const promptInput = recorder.getCapturedInput()
    expect(promptInput?.body.agent).toBe("Sisyphus - ultraworker")
  })

  test("returns generic prompt failure with task metadata", async () => {
    //#given
    const executeSync = await importExecuteSync()
    const deps = createDependencies({
      createOrGetSession: mock(async () => ({ sessionID: "ses-prompt-error", isNew: true })),
    })
    const toolContext = createToolContext()
    const recorder = createPromptAsyncRecorder(async () => {
      throw new Error("network exploded")
    })
    const args = {
      subagent_type: "librarian",
      description: "generic failure",
      prompt: "find docs",
      run_in_background: false,
    }

    //#when
    const result = await executeSync(args, toolContext, createContext(recorder.promptAsync) as never, deps)

    //#then
    expect(result).toContain("Error: Failed to send prompt: network exploded")
    expect(result).toContain("session_id: ses-prompt-error")
    expect(deps.waitForCompletion).not.toHaveBeenCalled()
    expect(deps.processMessages).not.toHaveBeenCalled()
  })

  test.each([
    ["a bare code", { code: "execution-home-elsewhere" }, "execution-home-elsewhere"],
    ["a bare tag", { _tag: "OwnerSealed" }, "OwnerSealed"],
    ["a named error", { name: "PromptAdmissionError", data: { message: "the session is archived" } }, "the session is archived"],
  ] as const)("#given the engine refuses the prompt with %s #when executeSync runs #then the call reports it", async (_name, refusal, expected) => {
    // given
    const executeSync = await importExecuteSync()
    const deps = createDependencies({ createOrGetSession: mock(async () => ({ sessionID: "ses-refused", isNew: true })) })
    const recorder = createPromptAsyncRecorder(async () => {
      throw refusal
    })

    // when
    const result = await executeSync(
      { subagent_type: "librarian", description: "refused", prompt: "find docs", run_in_background: false },
      createToolContext(),
      createContext(recorder.promptAsync) as never,
      deps,
    )

    // then
    expect(result).toContain(`Error: Failed to send prompt: ${expected}`)
    expect(deps.waitForCompletion).not.toHaveBeenCalled()
  })

  test("#given sync prompt returns ambiguous EOF after dispatch #when executeSync runs #then it waits for the existing session result", async () => {
    //#given
    const executeSync = await importExecuteSync()
    const deps = createDependencies({
      createOrGetSession: mock(async () => ({ sessionID: "ses-ambiguous-prompt", isNew: true })),
      waitForCompletion: mock(async () => {}),
      processMessages: mock(async () => "accepted response"),
    })
    const toolContext = createToolContext()
    const recorder = createPromptAsyncRecorder(async () => {
      throw new Error("JSON Parse error: Unexpected EOF")
    })
    const args = {
      subagent_type: "librarian",
      description: "ambiguous prompt",
      prompt: "find docs",
      run_in_background: false,
    }

    //#when
    const result = await executeSync(args, toolContext, createContext(recorder.promptAsync) as never, deps)

    //#then
    expect(result).toContain("accepted response")
    expect(result).toContain("session_id: ses-ambiguous-prompt")
    expect(deps.waitForCompletion).toHaveBeenCalledWith(
      "ses-ambiguous-prompt",
      toolContext,
      expect.objectContaining({ client: expect.anything() }),
      expect.any(Number),
      undefined,
      undefined,
    )
    expect(deps.processMessages).toHaveBeenCalledTimes(1)
  })

  test("does not send a duplicate sync prompt when a reused session is active", async () => {
    //#given
    const executeSync = await importExecuteSync()
    const deps = createDependencies({
      createOrGetSession: mock(async () => ({ sessionID: "ses-active-reuse", isNew: false })),
    })
    const toolContext = createToolContext()
    const recorder = createPromptAsyncRecorder()
    const args = {
      subagent_type: "explore",
      description: "active reuse",
      prompt: "find something",
      run_in_background: false,
      session_id: "ses-active-reuse",
    }

    //#when
    const result = await executeSync(
      args,
      toolContext,
      createContext(recorder.promptAsync, async () => ({ data: { "ses-active-reuse": { type: "busy" } } })) as never,
      deps,
    )

    //#then
    expect(recorder.promptAsync).toHaveBeenCalledTimes(0)
    expect(result).toContain("Error: Failed to send prompt")
    expect(result).toContain("session_id: ses-active-reuse")
    expect(deps.waitForCompletion).not.toHaveBeenCalled()
    expect(deps.processMessages).not.toHaveBeenCalled()
  })

  test("#given a reused sync session was just prompted #when executeSync is called again immediately #then the second prompt is rejected by the shared gate", async () => {
    //#given
    const executeSync = await importExecuteSync()
    const deps = createDependencies({
      createOrGetSession: mock(async () => ({ sessionID: "ses-reused-hold", isNew: false })),
    })
    const toolContext = createToolContext()
    const recorder = createPromptAsyncRecorder()
    const args = {
      subagent_type: "explore",
      description: "reused hold",
      prompt: "find something",
      run_in_background: false,
      session_id: "ses-reused-hold",
    }
    const context = createContext(recorder.promptAsync) as never

    //#when
    const first = await executeSync(args, toolContext, context, deps)
    const second = await executeSync(args, toolContext, context, deps)

    //#then
    expect(first).toContain("agent response")
    expect(second).toContain("prompt skipped by gate: reserved")
    expect(recorder.promptAsync).toHaveBeenCalledTimes(1)
    expect(deps.waitForCompletion).toHaveBeenCalledTimes(1)
    expect(deps.processMessages).toHaveBeenCalledTimes(1)
  })

  test("holds the reserved place of a new child until the call ends", async () => {
    //#given
    const { executeSync } = require("./sync-executor")

    const deps = {
      createOrGetSession: mock(async () => ({ sessionID: "ses-test-789", isNew: true })),
      waitForCompletion: mock(async () => {}),
      processMessages: mock(async () => {
        expect(spawnReservation.release).toHaveBeenCalledTimes(0)
        return "agent response"
      }),
      setSessionFallbackChain: mock(() => {}),
      clearSessionFallbackChain: mock(() => {}),
    }

    const spawnReservation = {
      spawnContext: { rootSessionID: "parent-session", parentDepth: 0, childDepth: 1 },
      release: mock(() => {}),
    }

    const args = {
      subagent_type: "explore",
      description: "test task",
      prompt: "find something",
    }

    const toolContext = {
      sessionID: "parent-session",
      messageID: "msg-4",
      agent: "sisyphus",
      abort: new AbortController().signal,
      metadata: mock(async () => {}),
    }

    const ctx = {
      client: {
        session: {
          prompt: mock(async () => ({ data: {} })),
          promptAsync: mock(async () => ({ data: {} })),
        },
      },
    }

    //#when
    await executeSync(args, toolContext, unsafeTestValue(ctx), deps, undefined, spawnReservation)

    //#then
    expect(spawnReservation.release).toHaveBeenCalledTimes(1)
  })

  test("strips legacy ZWSP-prefixed agent names from persisted sync prompt body (GH-3259)", async () => {
    //#given - persisted sync invocation from v3.14.0-v3.16.0 with ZWSP prefix on subagent_type
    const executeSync = await importExecuteSync()
    const deps = createDependencies()
    const toolContext = createToolContext()
    const recorder = createPromptAsyncRecorder()
    const args = {
      subagent_type: "\u200B\u200BHephaestus - Deep Agent",
      description: "legacy zwsp",
      prompt: "find something",
      run_in_background: false,
    }

    //#when
    await executeSync(args, toolContext, createContext(recorder.promptAsync) as never, deps)

    //#then
    expect(recorder.getCapturedInput()?.body.agent).toBe("Hephaestus - Deep Agent")
  })
})

export {}
