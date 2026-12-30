import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import * as storageDetection from "../../shared/opencode-storage-detection"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { resolveParentContext } from "./parent-context-resolver"
import type { ToolContextWithMetadata } from "./types"

// The history comes from the engine only where OpenCode keeps it in a database, which a test machine need not have.
let sqlite: ReturnType<typeof spyOn>
beforeEach(() => {
  sqlite = spyOn(storageDetection, "isSqliteBackend").mockReturnValue(true)
})
afterEach(() => sqlite.mockRestore())

test("delegate tools inherit the effective parent model rather than reading preferred history", async () => {
  const input = {
    sessionID: "ses_effective_parent",
    messageID: "msg_effective_parent",
    agent: "hephaestus",
    abort: new AbortController().signal,
    autoSwitch: {
      version: 1,
      preferred: { agent: "sisyphus", providerID: "anthropic", modelID: "claude-opus-5-5", variant: "high" },
      effective: { agent: "hephaestus", providerID: "openai", modelID: "gpt-6.2-sol", variant: "xhigh" },
    },
  } satisfies ToolContextWithMetadata & { autoSwitch: unknown }
  const result = await resolveParentContext(
    input,
    unsafeTestValue({
      session: {
        messages: async () => {
          throw new Error("effective parent must not consult preferred history")
        },
      },
    }),
  )

  expect(result).toEqual({
    sessionID: input.sessionID,
    messageID: input.messageID,
    agent: "hephaestus",
    model: { providerID: "openai", modelID: "gpt-6.2-sol", variant: "xhigh" },
  })
})

const input = {
  sessionID: "ses_calling_parent",
  messageID: "msg_calling",
  agent: "sisyphus",
  abort: new AbortController().signal,
} satisfies ToolContextWithMetadata

/** The newest prompt is on another model than the step that is making the call. */
const newerPrompt = [
  { info: { id: "msg_newer", role: "user", agent: "sisyphus", model: { providerID: "openai", modelID: "gpt-6.2-sol" } } },
]

test.each(["openai-unrestricted", "anthropic-cybersec", "anthropic-restricted"])(
  "the parent's model is the calling message's, not a newer prompt's (%s)",
  async (providerID) => {
    const asked: unknown[] = []
    const result = await resolveParentContext(
      input,
      unsafeTestValue({
        session: {
          message: async (request: { path: unknown }) => {
            asked.push(request.path)
            return { data: { info: { id: "msg_calling", role: "assistant", providerID, modelID: "calling-model", variant: "high" } } }
          },
          messages: async () => ({ data: newerPrompt }),
        },
      }),
    )
    expect(asked).toEqual([{ id: input.sessionID, messageID: input.messageID }])
    expect(result.model).toEqual({ providerID, modelID: "calling-model", variant: "high" })
  },
)

test.each([
  ["refused", async () => ({ error: { name: "NotFoundError" } })],
  ["failing", async () => Promise.reject(new Error("offline"))],
  ["without a model", async () => ({ data: { info: { id: "msg_calling", role: "assistant" } } })],
])("a calling message that is %s falls back to the session's history", async (_what, message) => {
  const result = await resolveParentContext(
    input,
    unsafeTestValue({ session: { message, messages: async () => ({ data: newerPrompt }) } }),
  )
  expect(result.model).toMatchObject({ providerID: "openai", modelID: "gpt-6.2-sol" })
})
