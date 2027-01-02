import { afterAll, describe, expect, it, mock } from "bun:test"

mock.module("../../shared/system-directive", () => ({
  createSystemDirective: (type: string) => `[DIRECTIVE:${type}]`,
  SystemDirectiveTypes: {
    TODO_CONTINUATION: "TODO CONTINUATION",
    RALPH_LOOP: "RALPH LOOP",
    BOULDER_CONTINUATION: "BOULDER CONTINUATION",
    DELEGATION_REQUIRED: "DELEGATION REQUIRED",
    SINGLE_TASK_ONLY: "SINGLE TASK ONLY",
    COMPACTION_CONTEXT: "COMPACTION CONTEXT",
    CONTEXT_WINDOW_MONITOR: "CONTEXT WINDOW MONITOR",
    PROMETHEUS_READ_ONLY: "PROMETHEUS READ-ONLY",
  },
}))

afterAll(() => {
  mock.restore()
})

import { createCompactionContextInjector } from "./index"
import { getCompactionAgentConfigCheckpoint, setCompactionAgentConfigCheckpoint } from "../../shared/compaction-agent-config-checkpoint"
import { getSessionTools, setSessionTools } from "../../shared/session-tools-store"

type PromptAsyncInput = {
  path: { id: string }
  body: {
    noReply?: boolean
    agent?: string
    model?: { providerID: string; modelID: string }
    tools?: Record<string, boolean | "allow" | "deny" | "ask">
    parts: Array<{
      type: "text"
      text: string
      synthetic?: true
      metadata?: { compaction_continue?: true }
    }>
  }
  query?: { directory: string }
}

function createMockContext(
  messageResponses: Array<Array<{ info?: Record<string, unknown> }>>,
  promptAsyncMock = mock(async () => ({})),
) {
  let callIndex = 0

  return {
    client: {
      session: {
        messages: mock(async () => {
          const response = messageResponses[Math.min(callIndex, messageResponses.length - 1)] ?? []
          callIndex += 1
          return { data: response }
        }),
        promptAsync: promptAsyncMock,
      },
    },
    directory: "/tmp/test",
  }
}

describe("createCompactionContextInjector", () => {
  describe("agent checkpoint recovery", () => {
    it("does not recover an older allow after both capture reads fail, even when history is readable again", async () => {
      const sessionID = "ses_failed_capture"
      const model = { providerID: "openai", modelID: "gpt-5" }
      const previous = { agent: "plan", model, tools: { bash: true } }
      setCompactionAgentConfigCheckpoint(sessionID, previous)
      setSessionTools(sessionID, { bash: false })
      let readable = false
      const current = { info: { agent: "plan", model, tools: { bash: false } } }
      const messages = mock(async ({ query }: { query?: { limit?: number } }) => {
        if (!readable) return { error: query?.limit ? "page unavailable" : "history unavailable" }
        return { data: query?.limit === 1 ? [{ info: { agent: "compaction" } }] : [current] }
      })
      const promptAsync = mock(async (_input: PromptAsyncInput) => ({}))
      const injector = createCompactionContextInjector({ ctx: { directory: "/tmp/test", client: { session: { messages, promptAsync } } } })

      await expect(injector.capture(sessionID)).rejects.toThrow("Reading full session history failed")
      expect(getCompactionAgentConfigCheckpoint(sessionID)).toEqual(previous)
      readable = true
      expect(await injector.restore(sessionID)).toBe(false)
      expect(promptAsync).not.toHaveBeenCalled()
      expect(getSessionTools(sessionID)).toEqual({ bash: false })
      expect(messages.mock.calls).toEqual([
        [{ path: { id: sessionID }, query: { limit: 50, parts: false } }],
        [{ path: { id: sessionID }, query: { parts: false } }],
      ])

      await injector.capture(sessionID)
      await injector.restore(sessionID)
      expect(promptAsync).toHaveBeenCalledTimes(1)
      expect(promptAsync.mock.calls[0]?.[0].body.tools).toEqual({ bash: false })
    })

    it("sends nothing after a background compaction, and still recovers after an ordinary one", async () => {
      //#given
      const model = { providerID: "openai", modelID: "gpt-5" }
      const own = [{ info: { role: "user", agent: "atlas", model } }]
      const lost = [
        { info: { role: "user", agent: "compaction", model: { providerID: "anthropic", modelID: "claude-opus-4-1" } } },
      ]
      const promptAsyncMock = mock(async (_input: PromptAsyncInput) => ({}))
      const injector = createCompactionContextInjector({
        ctx: createMockContext([own, lost, lost, own], promptAsyncMock),
      })
      const sessionID = "ses_background_checkpoint"
      await injector.capture(sessionID)

      //#when
      await injector.event({ event: { type: "session.compacted", properties: { sessionID, background: true } } })

      //#then
      expect(promptAsyncMock).not.toHaveBeenCalled()
      await injector.event({ event: { type: "session.compacted", properties: { sessionID } } })
      expect(promptAsyncMock).toHaveBeenCalledTimes(1)
    })

    it("re-injects checkpointed agent config after compaction when latest agent is lost", async () => {
      //#given
      const promptAsyncMock = mock(async (_input: PromptAsyncInput) => ({}))
      const ctx = createMockContext(
        [
          [
            {
              info: {
                role: "user",
                agent: "atlas",
                model: { providerID: "openai", modelID: "gpt-5" },
                tools: { bash: "allow" },
              },
            },
          ],
          [
            {
              info: {
                role: "user",
                agent: "compaction",
                model: { providerID: "anthropic", modelID: "claude-opus-4-1" },
              },
            },
          ],
          [
            {
              info: {
                role: "user",
                agent: "compaction",
                model: { providerID: "anthropic", modelID: "claude-opus-4-1" },
              },
            },
          ],
          [
            {
              info: {
                role: "user",
                agent: "atlas",
                model: { providerID: "openai", modelID: "gpt-5" },
                tools: { bash: true },
              },
            },
          ],
        ],
        promptAsyncMock,
      )
      const injector = createCompactionContextInjector({ ctx })

      //#when
      await injector.capture("ses_checkpoint")
      await injector.event({
        event: { type: "session.compacted", properties: { sessionID: "ses_checkpoint" } },
      })

      //#then
      const recoveryCall = promptAsyncMock.mock.calls[0]?.[0]
      expect(recoveryCall?.path).toEqual({ id: "ses_checkpoint" })
      expect(recoveryCall?.body.noReply).toBe(true)
      expect(recoveryCall?.body.agent).toBe("atlas")
      expect(recoveryCall?.body.model).toEqual({ providerID: "openai", modelID: "gpt-5" })
      expect(recoveryCall?.body.tools).toEqual({ bash: true })
      expect(recoveryCall?.body.parts[0]?.type).toBe("text")
      expect(recoveryCall?.body.parts[0]?.synthetic).toBe(true)
      expect(recoveryCall?.body.parts[0]?.metadata).toEqual({
        compaction_continue: true,
        omoDirective: { kind: "compaction-recovery" },
      })
      expect(recoveryCall?.query).toEqual({ directory: "/tmp/test" })
    })

    it("re-injects checkpointed agent config during autocontinue before synthetic continue", async () => {
      //#given
      const promptAsyncMock = mock(async (_input: PromptAsyncInput) => ({}))
      const ctx = createMockContext(
        [
          [
            {
              info: {
                role: "user",
                agent: "atlas",
                model: { providerID: "openai", modelID: "gpt-5" },
                tools: { bash: "allow" },
              },
            },
          ],
          [
            {
              info: {
                role: "user",
                agent: "compaction",
                model: { providerID: "anthropic", modelID: "claude-opus-4-1" },
              },
            },
          ],
          [
            {
              info: {
                role: "user",
                agent: "compaction",
                model: { providerID: "anthropic", modelID: "claude-opus-4-1" },
              },
            },
          ],
          [
            {
              info: {
                role: "user",
                agent: "atlas",
                model: { providerID: "openai", modelID: "gpt-5" },
                tools: { bash: true },
              },
            },
          ],
        ],
        promptAsyncMock,
      )
      const injector = createCompactionContextInjector({ ctx })

      //#when
      await injector.capture("ses_autocontinue_checkpoint")
      const restored = await injector.restore("ses_autocontinue_checkpoint")

      //#then
      expect(restored).toBe(true)
      const recoveryCall = promptAsyncMock.mock.calls[0]?.[0]
      expect(recoveryCall?.path).toEqual({ id: "ses_autocontinue_checkpoint" })
      expect(recoveryCall?.body.noReply).toBe(true)
      expect(recoveryCall?.body.agent).toBe("atlas")
      expect(recoveryCall?.body.model).toEqual({ providerID: "openai", modelID: "gpt-5" })
      expect(recoveryCall?.body.tools).toEqual({ bash: true })
      expect(recoveryCall?.body.parts[0]?.type).toBe("text")
      expect(recoveryCall?.body.parts[0]?.synthetic).toBe(true)
      expect(recoveryCall?.body.parts[0]?.metadata).toEqual({
        compaction_continue: true,
        omoDirective: { kind: "compaction-recovery" },
      })
      expect(recoveryCall?.query).toEqual({ directory: "/tmp/test" })
    })

    it("clears stale checkpoint when the next compaction capture has no prompt config", async () => {
      //#given
      const promptAsyncMock = mock(async () => ({}))
      const sessionID = "ses_empty_checkpoint_capture"
      setCompactionAgentConfigCheckpoint(sessionID, {
        agent: "atlas",
        model: { providerID: "openai", modelID: "gpt-5" },
        tools: { bash: true },
      })
      const ctx = createMockContext([[], [], []], promptAsyncMock)
      const injector = createCompactionContextInjector({ ctx })

      //#when
      await injector.capture(sessionID)
      const restored = await injector.restore(sessionID)

      //#then
      expect(restored).toBe(false)
      expect(promptAsyncMock).not.toHaveBeenCalled()
    })
  })
})
