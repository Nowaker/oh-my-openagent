/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { tmpdir } from "node:os"
import type { PluginInput } from "@opencode-ai/plugin"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { resetLiveServerRouteForTesting } from "../../shared/live-server-route"
import { releaseAllPromptAsyncReservationsForTesting } from "../../shared/prompt-async-gate"
import { BackgroundManager } from "./manager"

afterEach(() => {
  releaseAllPromptAsyncReservationsForTesting()
  resetLiveServerRouteForTesting()
})

/** A parent step that finished on a failed tool call, as a fork copies it (the streaming message is left out). */
const FAILED_TOOL_STEP = [
  { info: { id: "msg_1", role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "Review the diff" }] },
  {
    info: { id: "msg_2", role: "assistant", finish: "tool-calls", time: { created: 2, completed: 3 } },
    parts: [{ type: "tool", tool: "bash", callID: "call_1", state: { status: "error", error: "exit 1" } }],
  },
]

/** Launches one child and returns whether its launch prompt was sent, once the launch dispatch has settled. */
async function launch(input: { readonly messages: () => Promise<unknown>; readonly forkFromParent?: boolean }) {
  const prompts: string[] = []
  const client = {
    session: {
      get: async () => ({ data: { directory: "/parent" } }),
      create: async () => ({ data: { id: "ses_created" } }),
      fork: async () => ({ data: { id: "ses_fork" } }),
      status: async () => ({ data: {} }),
      messages: input.messages,
      promptAsync: async (request: { path: { id: string } }) => {
        prompts.push(request.path.id)
        return {}
      },
      abort: async () => ({}),
    },
  }
  const manager = new BackgroundManager({
    pluginContext: unsafeTestValue<PluginInput>({ client, directory: tmpdir() }),
  })
  const recovery = manager["taskRecovery"]
  const dispatch = recovery.dispatch.bind(recovery)
  const settled = Promise.withResolvers<unknown>()
  recovery.dispatch = (...args: Parameters<typeof dispatch>) => {
    const result = dispatch(...args)
    result.then(
      () => settled.resolve(undefined),
      (error: unknown) => settled.resolve(error),
    )
    return result
  }

  await manager.launch({
    description: "Review diff",
    prompt: "Review the diff",
    agent: "explore",
    parentSessionId: "ses_parent",
    parentMessageId: "msg_parent",
    ...(input.forkFromParent && { forkFromParent: true }),
  })
  const refusal = await settled.promise
  await manager.shutdown()
  return { prompts, refusal }
}

describe("a background launch and the prompt gate's history check", () => {
  test("#given a new child whose history cannot be read #when the task starts #then its launch prompt is sent", async () => {
    // when
    const result = await launch({ messages: async () => ({ error: { name: "BadRequest" } }) })

    // then
    expect(result.refusal).toBeUndefined()
    expect(result.prompts).toEqual(["ses_created"])
  })

  test("#given a fork whose copied parent history ends on a failed tool call #when the task starts #then its launch prompt is sent", async () => {
    // when
    const result = await launch({ messages: async () => ({ data: FAILED_TOOL_STEP }), forkFromParent: true })

    // then
    expect(result.refusal).toBeUndefined()
    expect(result.prompts).toEqual(["ses_fork"])
  })
})
