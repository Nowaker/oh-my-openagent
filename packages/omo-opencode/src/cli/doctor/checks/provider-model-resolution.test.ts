import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { checkModels } from "./model-resolution"

describe("provider model resolution", () => {
  let originalHome: string | undefined
  let temporaryDirectory = ""

  beforeEach(() => {
    originalHome = process.env.HOME
    temporaryDirectory = mkdtempSync(join(tmpdir(), "omo-provider-model-resolution-"))
    process.env.HOME = temporaryDirectory
  })

  afterEach(() => {
    rmSync(temporaryDirectory, { recursive: true, force: true })
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
  })

  it("#given provider pins #when checking models #then reports what a call naming the provider runs on, without a value the config drops", async () => {
    mkdirSync(join(temporaryDirectory, ".omo"))
    writeFileSync(
      join(temporaryDirectory, ".omo", "omo.jsonc"),
      JSON.stringify({
        "[opencode]": {
          categories: { quick: { model: "openai/gpt-6-luna-fast" } },
          provider_models: {
            anthropic: {
              agents: { momus: { model: "anthropic/claude-opus-5-6", variant: "high" } },
              categories: {
                quick: { model: "anthropic/claude-haiku-5-5" },
                writing: { model: "anthropic/claude-opus-5-6", variant: 7 },
                unknown: { model: "anthropic/claude-haiku-5-5" },
              },
            },
          },
        },
      }),
    )

    const { providerModels } = await checkModels()

    expect(providerModels).toContainEqual({
      provider: "anthropic",
      kind: "agents",
      name: "momus",
      model: "anthropic/claude-opus-5-6",
      variant: "high",
    })
    expect(providerModels).toContainEqual({
      provider: "anthropic",
      kind: "categories",
      name: "quick",
      model: "anthropic/claude-haiku-5-5",
    })
    expect(providerModels?.find(({ name }) => name === "writing")?.variant).toBeUndefined()
    expect(providerModels?.map(({ name }) => name)).not.toContain("unknown")
  })
})
