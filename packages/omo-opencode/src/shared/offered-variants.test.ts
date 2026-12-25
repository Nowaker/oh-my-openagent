import { describe, expect, test } from "bun:test"
import { readOfferedVariants } from "./offered-variants"

const opus = { "claude-opus-5-5": { variants: { high: {}, max: {} } } }

/** Like the SDK's client: `list` needs its own object. */
class Provider {
  constructor(private readonly answer: unknown) {}
  async list() {
    if (this.answer instanceof Error) throw this.answer
    return this.answer
  }
}
const read = (answer: unknown, providerID: string, modelID = "claude-opus-5-5") =>
  readOfferedVariants({ provider: new Provider(answer) }, { providerID, modelID })

describe("readOfferedVariants", () => {
  const catalog = {
    data: {
      all: [
        { id: "anthropic", models: opus },
        { id: "anthropic-cybersec", models: { "claude-opus-5-5": { variants: { high: {} } } } },
      ],
    },
  }

  test.each([
    ["anthropic", "claude-opus-5-5", ["high", "max"]],
    ["anthropic-cybersec", "claude-opus-5-5", ["high"]],
    ["anthropic-restricted", "claude-opus-5-5", []],
    ["anthropic", "claude-haiku-4-5", []],
  ])("reads what %s/%s itself offers", async (providerID, modelID, offered) => {
    expect(await read(catalog, providerID, modelID)).toEqual(offered)
  })

  test.each([
    ["throws", new Error("offline")],
    ["answers with an error", { error: { name: "UnknownError" } }],
  ])("doesn't know the efforts when the catalog %s", async (_name, answer) => {
    expect(await read(answer, "anthropic")).toBeUndefined()
  })

  test("doesn't know the efforts without a client", async () => {
    expect(
      await readOfferedVariants(undefined, { providerID: "anthropic", modelID: "claude-opus-5-5" }),
    ).toBeUndefined()
  })
})
