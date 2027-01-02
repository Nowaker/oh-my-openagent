import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { releaseAllPromptAsyncReservationsForTesting } from "../shared/prompt-async-gate"
import { handleDetectedCompletion } from "./completion-handler"
import { injectContinuationPrompt } from "./continuation-prompt-injector"

describe("ralph-loop continuation prompt injector", () => {
  afterEach(() => {
    releaseAllPromptAsyncReservationsForTesting()
  })

  test("sends nothing after a person ended the session's turn between two steps", async () => {
    const sent: unknown[] = []
    const ctx = { client: { session: {
      messages: async () => ({ data: [{ info: { role: "assistant", finish: "stop", ended: "cancel" } }] }),
      promptAsync: async (input: unknown) => { sent.push(input); return {} },
    } } }
    const result = await injectContinuationPrompt(ctx as never, { sessionID: "ses_person_stop", prompt: "continue", directory: "/tmp/test", apiTimeoutMs: 50 })
    expect(result).toEqual({ status: "deferred", reason: "stopped" })
    expect(sent).toEqual([])
  })

  test("arms no retry of the verification prompt after a person ended the turn", async () => {
    const ctx = { client: { session: {
      messages: async () => ({ data: [{ info: { role: "assistant", finish: "stop", ended: "cancel" } }] }),
      promptAsync: async () => ({}),
    } } }
    const state = { active: true, iteration: 1, prompt: "Build", started_at: "2027-01-01T00:00:00.000Z", session_id: "ses_verify", completion_promise: "DONE", ultrawork: true }
    const loopState = { clear: () => true, markVerificationPending: () => state, getState: () => state }
    const timers = spyOn(globalThis, "setTimeout")
    try {
      await handleDetectedCompletion(ctx as never, { sessionID: "ses_verify", state, loopState, directory: "/tmp/test", apiTimeoutMs: 50 })
      expect(timers.mock.calls.filter(([, delay]) => delay === 1_000)).toEqual([])
    } finally {
      timers.mockRestore()
    }
  })

  test("#given promptAsync resolves SDK error #when injecting continuation prompt #then it returns rejection without throwing", async () => {
    // given
    const ctx = {
      client: {
        session: {
          messages: async () => ({ data: [] }),
          promptAsync: async () => ({
            error: { message: "prompt rejected by OpenCode" },
            response: { status: 400 },
          }),
        },
      },
    }

    // when
    const result = await injectContinuationPrompt(ctx as never, {
      sessionID: "ses_rejected_fields_response",
      prompt: "continue",
      directory: "/tmp/test",
      apiTimeoutMs: 50,
    })

    // then
    expect(result.status).toBe("rejected")
    if (result.status === "rejected") {
      expect(String(result.error)).toContain("prompt rejected by OpenCode")
    }
  })

  test("#given promptAsync resolves circular SDK error #when injecting continuation prompt #then it returns rejection without throwing", async () => {
    // given
    const circularError: Record<string, unknown> = {}
    circularError.self = circularError
    const ctx = {
      client: {
        session: {
          messages: async () => ({ data: [] }),
          promptAsync: async () => ({
            error: circularError,
          }),
        },
      },
    }

    // when
    const result = await injectContinuationPrompt(ctx as never, {
      sessionID: "ses_rejected_circular_response",
      prompt: "continue",
      directory: "/tmp/test",
      apiTimeoutMs: 50,
    })

    // then
    expect(result.status).toBe("rejected")
    if (result.status === "rejected") {
      expect(String(result.error)).toContain("[object Object]")
    }
  })

  test("#given promptAsync rejects #when injecting continuation prompt #then it returns rejection without throwing", async () => {
    // given
    const ctx = {
      client: {
        session: {
          messages: async () => ({ data: [] }),
          promptAsync: async () => {
            throw new Error("network rejected promptAsync")
          },
        },
      },
    }

    // when
    const result = await injectContinuationPrompt(ctx as never, {
      sessionID: "ses_rejected_promise",
      prompt: "continue",
      directory: "/tmp/test",
      apiTimeoutMs: 50,
    })

    // then
    expect(result.status).toBe("rejected")
    if (result.status === "rejected") {
      expect(String(result.error)).toContain("network rejected promptAsync")
    }
  })

  test("#given promptAsync may have accepted before EOF #when injecting continuation prompt #then it returns dispatched", async () => {
    // given
    const ctx = {
      client: {
        session: {
          messages: async () => ({ data: [] }),
          promptAsync: async () => {
            throw new Error("JSON Parse error: Unexpected EOF")
          },
        },
      },
    }

    // when
    const result = await injectContinuationPrompt(ctx as never, {
      sessionID: "ses_ralph_eof",
      prompt: "continue",
      directory: "/tmp/test",
      apiTimeoutMs: 50,
    })

    // then
    expect(result.status).toBe("dispatched")
  })

  test("#given inherited message lookup fails #when latest assistant state cannot be inspected #then continuation is deferred", async () => {
    // given
    let promptCalls = 0
    const ctx = {
      client: {
        session: {
          messages: async () => {
            throw new Error("messages unavailable")
          },
          promptAsync: async () => {
            promptCalls += 1
            return {}
          },
        },
      },
    }

    // when
    const result = await injectContinuationPrompt(ctx as never, {
      sessionID: "ses_ralph_message_lookup_failed",
      prompt: "continue",
      directory: "/tmp/test",
      apiTimeoutMs: 50,
    })

    // then
    expect(result).toEqual({ status: "deferred", reason: "history-unknown" })
    expect(promptCalls).toBe(0)
  })

  test("#given a reset iteration's new session whose history cannot be read #when its continuation is injected #then the prompt is sent", async () => {
    // given
    const sent: string[] = []
    const ctx = {
      client: {
        session: {
          messages: async (input: { path: { id: string } }) =>
            input.path.id === "ses_ralph_previous" ? { data: [] } : { error: { name: "BadRequest" } },
          promptAsync: async (input: { path: { id: string } }) => {
            sent.push(input.path.id)
            return {}
          },
        },
      },
    }

    // when
    const result = await injectContinuationPrompt(ctx as never, {
      sessionID: "ses_ralph_new",
      inheritFromSessionID: "ses_ralph_previous",
      prompt: "continue",
      directory: "/tmp/test",
      apiTimeoutMs: 50,
    })

    // then
    expect(result).toEqual({ status: "dispatched" })
    expect(sent).toEqual(["ses_ralph_new"])
  })

  test("#given inherited message agent has ZWSP prefix #when injecting continuation prompt #then promptAsync receives registered display agent", async () => {
    // given
    let promptBody: { agent?: string; noReply?: boolean } | undefined
    let promptPart:
      | {
          text: string
          synthetic?: boolean
          metadata?: Record<string, unknown>
        }
      | undefined
    const ctx = {
      client: {
        session: {
          messages: async () => ({
            data: [{ info: { agent: "\u200bSisyphus - Ultraworker" } }],
          }),
          promptAsync: async (input: {
            body: {
              agent?: string
              noReply?: boolean
              parts?: Array<{
                text: string
                synthetic?: boolean
                metadata?: Record<string, unknown>
              }>
            }
          }) => {
            promptBody = input.body
            promptPart = input.body.parts?.[0]
            return {}
          },
        },
      },
    }

    // when
    await injectContinuationPrompt(ctx as never, {
      sessionID: "ses_ralph_zwsp_agent",
      prompt: "continue",
      directory: "/tmp/test",
      apiTimeoutMs: 50,
    })

    // then
    expect(promptBody?.agent).toBe("Sisyphus - Ultraworker")
    expect(promptBody?.agent).not.toContain("\u200b")
    expect(promptBody?.noReply).toBeUndefined()
    expect(promptPart?.synthetic).toBe(true)
    expect(promptPart?.metadata?.compaction_continue).toBe(true)
  })

  test("#given inherited message agent has no ZWSP prefix #when injecting continuation prompt #then promptAsync receives registered display agent", async () => {
    // given
    let promptBody: { agent?: string } | undefined
    const ctx = {
      client: {
        session: {
          messages: async () => ({
            data: [{ info: { agent: "Sisyphus - Ultraworker" } }],
          }),
          promptAsync: async (input: { body: { agent?: string } }) => {
            promptBody = input.body
            return {}
          },
        },
      },
    }

    // when
    await injectContinuationPrompt(ctx as never, {
      sessionID: "ses_ralph_clean_agent",
      prompt: "continue",
      directory: "/tmp/test",
      apiTimeoutMs: 50,
    })

    // then
    expect(promptBody?.agent).toBe("Sisyphus - Ultraworker")
  })

  test("#given inherited message model includes variant #when injecting continuation prompt #then promptAsync receives variant as a top-level field", async () => {
    // given
    let promptBody:
      | {
          model?: { providerID: string; modelID: string }
          variant?: string
        }
      | undefined
    const model = {
      providerID: "openai",
      modelID: "gpt-5.5",
      variant: "max",
    }
    const ctx = {
      client: {
        session: {
          messages: async () => ({
            data: [{ info: { agent: "sisyphus", model } }],
          }),
          promptAsync: async (input: {
            body: {
              model?: { providerID: string; modelID: string }
              variant?: string
            }
          }) => {
            promptBody = input.body
            return {}
          },
        },
      },
    }

    // when
    await injectContinuationPrompt(ctx as never, {
      sessionID: "ses_ralph_variant",
      prompt: "continue",
      directory: "/tmp/test",
      apiTimeoutMs: 50,
    })

    // then
    expect(promptBody?.model).toEqual({
      providerID: "openai",
      modelID: "gpt-5.5",
    })
    expect(promptBody?.variant).toBe("max")
  })

  test("#given the newest assistant message carries a flat variant #when injecting continuation prompt #then promptAsync receives the variant as a top-level field", async () => {
    // given
    let promptBody:
      | {
          model?: { providerID: string; modelID: string }
          variant?: string
        }
      | undefined
    const ctx = {
      client: {
        session: {
          messages: async () => ({
            data: [
              {
                info: {
                  role: "user",
                  agent: "sisyphus",
                  model: { providerID: "openai", modelID: "gpt-5.5", variant: "max" },
                },
              },
              {
                info: {
                  role: "assistant",
                  finish: "stop",
                  agent: "sisyphus",
                  providerID: "openai",
                  modelID: "gpt-5.5",
                  variant: "max",
                },
              },
            ],
          }),
          promptAsync: async (input: {
            body: {
              model?: { providerID: string; modelID: string }
              variant?: string
            }
          }) => {
            promptBody = input.body
            return {}
          },
        },
      },
    }

    // when
    await injectContinuationPrompt(ctx as never, {
      sessionID: "ses_ralph_flat_variant",
      prompt: "continue",
      directory: "/tmp/test",
      apiTimeoutMs: 50,
    })

    // then
    expect(promptBody?.model).toEqual({
      providerID: "openai",
      modelID: "gpt-5.5",
    })
    expect(promptBody?.variant).toBe("max")
  })
})
