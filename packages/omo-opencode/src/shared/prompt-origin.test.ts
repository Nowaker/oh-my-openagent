import { describe, expect, test } from "bun:test"
import {
  createInternalAgentTextPart,
  isSyntheticOrInternalUserMessage,
  OMO_INTERNAL_INITIATOR_MARKER,
} from "./internal-initiator-marker"
import { createPromptOrigin, promptOriginDispatchOptions, registerPromptOriginClient } from "./prompt-origin"

const origin = createPromptOrigin("subagent")
const input = {
  path: { id: "ses_child" },
  body: {
    agent: "explore",
    model: { providerID: "openai-unrestricted", modelID: "gpt-6.2-sol" },
    variant: "high",
    parts: [createInternalAgentTextPart("go on")],
  },
}

function map(client: object, oneTurnRoute: boolean, prompt: typeof input | { path: object; body: object } = input) {
  const options = promptOriginDispatchOptions(origin, { oneTurnRoute })
  if (!("mapInputForClient" in options)) throw new Error("expected a mapping")
  return options.mapInputForClient(client, prompt) as { body: Record<string, unknown> & { parts: Array<{ type: string; text: string }> } }
}

describe("a prompt that names its route for one turn", () => {
  test("names it beside the prompt's own fields", () => {
    const client = {}
    registerPromptOriginClient(client)
    const { body } = map(client, true)
    expect(body).toMatchObject({ agent: "explore", model: input.body.model, variant: "high", promptOrigin: origin })
    expect(body.promptOptions).toEqual({ agent: "explore", model: input.body.model, variant: "high" })
  })

  test("carries no marker in its text, where the engine would read it, and still counts as OMO's own", () => {
    const client = {}
    registerPromptOriginClient(client)
    const { parts } = map(client, true).body
    expect(parts[0]?.text).toBe("go on")
    expect(isSyntheticOrInternalUserMessage({ role: "user", parts })).toBe(true)
  })

  test("a part that never was OMO's own does not become it", () => {
    const client = {}
    registerPromptOriginClient(client)
    const parts = [{ type: "text", text: "go on" }]
    expect(map(client, true, { ...input, body: { ...input.body, parts } }).body.parts).toEqual(parts)
  })

  test("without a model there is no route, and the marker stays", () => {
    const client = {}
    registerPromptOriginClient(client)
    const { body } = map(client, true, { ...input, body: { agent: "explore", parts: input.body.parts } })
    expect(body).not.toHaveProperty("promptOptions")
    expect(body.parts[0]?.text).toContain(OMO_INTERNAL_INITIATOR_MARKER)
  })

  test("stock opencode gets the prompt as it was", () => {
    expect(map({}, true)).toBe(input as never)
  })

  test("a launch only gets its origin", () => {
    const client = {}
    registerPromptOriginClient(client)
    expect(map(client, false).body).toEqual({ ...input.body, promptOrigin: origin })
  })
})
