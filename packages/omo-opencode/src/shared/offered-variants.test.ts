import { afterEach, describe, expect, jest, setSystemTime, test } from "bun:test"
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

  describe("the read", () => {
    const model = { providerID: "anthropic", modelID: "claude-opus-5-5" }
    /** A client that counts its reads and gives the next answer to each. */
    function countingClient(...answers: Array<() => Promise<unknown>>) {
      const reads = { count: 0 }
      return { reads, client: { provider: { list: () => answers[Math.min(reads.count++, answers.length - 1)]!() } } }
    }
    const answered = async () => catalog
    afterEach(() => {
      jest.useRealTimers()
      setSystemTime()
    })

    test("doesn't hold a prompt when the catalog never answers, and is tried again for the next one", async () => {
      jest.useFakeTimers()
      const { reads, client } = countingClient(() => new Promise(() => {}), answered)
      const waiting = readOfferedVariants(client, model)
      jest.advanceTimersByTime(2_000)
      expect(await waiting).toBeUndefined()
      expect(await readOfferedVariants(client, model)).toEqual(["high", "max"])
      expect(reads.count).toBe(2)
    })

    test("is shared by callers that come together, and kept for a minute", async () => {
      const start = new Date("2026-12-25T10:00:00Z").getTime()
      setSystemTime(start)
      const { reads, client } = countingClient(answered)
      await Promise.all([readOfferedVariants(client, model), readOfferedVariants(client, model)])
      setSystemTime(start + 59_000)
      expect(await readOfferedVariants(client, model)).toEqual(["high", "max"])
      expect(reads.count).toBe(1)
      setSystemTime(start + 60_000)
      await readOfferedVariants(client, model)
      expect(reads.count).toBe(2)
    })

    test("isn't kept when it failed", async () => {
      const { reads, client } = countingClient(() => Promise.reject(new Error("offline")), answered)
      expect(await readOfferedVariants(client, model)).toBeUndefined()
      expect(await readOfferedVariants(client, model)).toEqual(["high", "max"])
      expect(reads.count).toBe(2)
    })
  })

  test("doesn't know the efforts without a client", async () => {
    expect(
      await readOfferedVariants(undefined, { providerID: "anthropic", modelID: "claude-opus-5-5" }),
    ).toBeUndefined()
  })
})
