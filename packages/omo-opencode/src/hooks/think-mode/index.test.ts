import { describe, expect, it } from "bun:test"
import { vibetermDelivery } from "../../../../../test-support/vibeterm-delivery"
import { createThinkModeHook, detectThinkKeyword } from "./index"

const MODEL = { providerID: "anthropic", modelID: "claude-opus-5-5" }
const HIGH = { thinking: { type: "adaptive" }, effort: "high" }

type Part = { type: string; text?: string; [key: string]: unknown }

async function setup(parts: Part[], model: Record<string, unknown> = MODEL) {
  const hook = createThinkModeHook()
  const output = { message: { id: "msg_1", agent: "sisyphus", model: { ...model } }, parts }
  await hook["chat.message"]({ sessionID: "ses_1" }, output)
  /** The options of one request, for the message and agent given. */
  const options = async (message: Record<string, unknown> = output.message, agent = "sisyphus") => {
    const params = { options: { toolStreaming: false } }
    await hook["chat.params"](
      { sessionID: "ses_1", agent, message, model: { ...MODEL, variants: { high: HIGH } } },
      params,
    )
    return params.options
  }
  return { hook, output, options }
}

const typed = (text: string): Part[] => [{ type: "text", text }]
const RAISED = { toolStreaming: false, ...HIGH }
const UNCHANGED = { toolStreaming: false }

describe("createThinkModeHook", () => {
  it("answers the message at high effort and leaves the message, which the session copies its effort from, alone", async () => {
    const { output, options } = await setup(typed("Please think deeply about this"))
    expect(await options()).toEqual(RAISED)
    expect(await options()).toEqual(RAISED)
    expect(output.message.model).toEqual(MODEL)
  })

  it("leaves the next message alone", async () => {
    const { hook, options } = await setup(typed("ultrathink about this"))
    const next = { id: "msg_2", agent: "sisyphus", model: MODEL }
    await hook["chat.message"]({ sessionID: "ses_1" }, { message: next, parts: typed("go on") })
    expect(await options(next)).toEqual(UNCHANGED)
  })

  it("raises both of two messages that asked, also while the first is still being answered", async () => {
    const { hook, options } = await setup(typed("ultrathink about this"))
    const next = { id: "msg_2", agent: "sisyphus", model: MODEL }
    await hook["chat.message"]({ sessionID: "ses_1" }, { message: next, parts: typed("think about that too") })
    expect(await options()).toEqual(RAISED)
    expect(await options(next)).toEqual(RAISED)
  })

  it("leaves an effort alone that was configured after the hook ran", async () => {
    const { output, options } = await setup(typed("ulw think this through"))
    expect(await options({ ...output.message, model: { ...MODEL, variant: "max" } })).toEqual(UNCHANGED)
  })

  it("leaves the title written for the same message alone", async () => {
    const { options } = await setup(typed("ultrathink about this"))
    expect(await options(undefined, "title")).toEqual(UNCHANGED)
  })

  it.each([
    ["no keyword", typed("Please solve this directly"), MODEL],
    ["a picked effort", typed("think through this"), { ...MODEL, variant: "low" }],
    ["a model that is already the high one", typed("think deeply"), { providerID: "openai", modelID: "gpt-5-high" }],
    ["another session's message", [vibetermDelivery("vibeterm_prompt_session", "I think this is done")], MODEL],
  ])("changes nothing for %s", async (_name, parts, model) => {
    const { options } = await setup(parts, model)
    expect(await options()).toEqual(UNCHANGED)
  })

  it("counts a person's prompt sent through Vibeterm", async () => {
    const { options } = await setup([vibetermDelivery("vibeterm_api_prompt", "ultrathink about this")])
    expect(await options()).toEqual(RAISED)
  })
})

describe("detectThinkKeyword", () => {
  it.each(["Think about it", "bitte denk nach", "подумай, думай!", "깊이 생각해줘", "よく考えて"])(
    "finds %p",
    (text) => {
      expect(detectThinkKeyword(text)).toBe(true)
    },
  )

  it.each(["the expense report", "compensate for drift", "rethink nothing", "run `think`", "edit think.ts"])(
    "does not find one in %p",
    (text) => {
      expect(detectThinkKeyword(text)).toBe(false)
    },
  )
})
