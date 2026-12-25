import { describe, expect, test } from "bun:test"
import { readOfferedVariants } from "./offered-variants"

const opus = { "claude-opus-5-5": { variants: { high: {}, max: {} } } }

const read = (answer: unknown, providerID: string, modelID = "claude-opus-5-5") =>
  readOfferedVariants({ config: { providers: async () => answer } }, { providerID, modelID })

describe("readOfferedVariants", () => {
  const catalog = {
    data: {
      providers: [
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

  test("doesn't know the efforts when the catalog cannot be read", async () => {
    expect(await read({ error: { name: "UnknownError" } }, "anthropic")).toBeUndefined()
  })
})
