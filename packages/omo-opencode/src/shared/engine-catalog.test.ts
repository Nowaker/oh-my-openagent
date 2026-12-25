import { afterEach, describe, expect, jest, setSystemTime, test } from "bun:test"
import { keepEngineCatalog, readEngineCatalog } from "./engine-catalog"

const answer = {
  data: {
    providers: [
      { id: "anthropic", models: { "claude-opus-5-5": { variants: { high: {}, max: {} } }, "claude-haiku-4-5": {} } },
      { id: "anthropic-cybersec", models: { "claude-opus-5-5": { variants: { high: {} } } } },
    ],
  },
}
const catalog = new Map([
  [
    "anthropic",
    new Map([
      ["claude-opus-5-5", ["high", "max"]],
      ["claude-haiku-4-5", []],
    ]),
  ],
  ["anthropic-cybersec", new Map([["claude-opus-5-5", ["high"]]])],
])

/** A client that counts its reads and gives the next answer to each. Like the SDK's, `providers` needs its own object. */
class Config {
  count = 0
  constructor(private readonly answers: Array<() => Promise<unknown>>) {}
  providers() {
    return this.answers[Math.min(this.count++, this.answers.length - 1)]!()
  }
}
const clientOf = (...answers: Array<() => Promise<unknown>>) => ({ config: new Config(answers) })
const answered = async () => answer

afterEach(() => {
  jest.useRealTimers()
  setSystemTime()
})

describe("readEngineCatalog", () => {
  test("lists the variants of every model of every provider", async () => {
    expect(await readEngineCatalog(clientOf(answered))).toEqual(catalog)
  })

  test.each([
    ["the read throws", clientOf(() => Promise.reject(new Error("offline")))],
    ["the read answers with an error", clientOf(async () => ({ error: { name: "UnknownError" } }))],
    ["the client has no such call", {}],
    ["there is no client", undefined],
  ])("is unknown when %s", async (_name, client) => {
    expect(await readEngineCatalog(client)).toBeUndefined()
  })

  test("holds nobody for more than two seconds, and is read again for the next caller", async () => {
    jest.useFakeTimers()
    const client = clientOf(() => new Promise(() => {}), answered)
    const waiting = readEngineCatalog(client)
    jest.advanceTimersByTime(2_000)
    expect(await waiting).toBeUndefined()
    expect(await readEngineCatalog(client)).toEqual(catalog)
    expect(client.config.count).toBe(2)
  })

  test("keeps an answer that comes after the two seconds, for the next caller", async () => {
    jest.useFakeTimers()
    const slow = Promise.withResolvers<unknown>()
    const client = clientOf(() => slow.promise)
    const waiting = readEngineCatalog(client)
    jest.advanceTimersByTime(2_000)
    expect(await waiting).toBeUndefined()
    slow.resolve(answer)
    await slow.promise
    expect(await readEngineCatalog(client)).toEqual(catalog)
    expect(client.config.count).toBe(1)
  })

  test("is shared by callers that come together, and kept for a minute, for this client alone", async () => {
    const start = new Date("2026-12-25T10:00:00Z").getTime()
    setSystemTime(start)
    const client = clientOf(answered)
    await Promise.all([readEngineCatalog(client), readEngineCatalog(client)])
    setSystemTime(start + 59_000)
    await readEngineCatalog(client)
    expect(client.config.count).toBe(1)
    const other = clientOf(answered)
    await readEngineCatalog(other)
    expect(other.config.count).toBe(1)
    setSystemTime(start + 60_000)
    await readEngineCatalog(client)
    expect(client.config.count).toBe(2)
  })

  test("isn't kept when it failed", async () => {
    const client = clientOf(() => Promise.reject(new Error("offline")), answered)
    expect(await readEngineCatalog(client)).toBeUndefined()
    expect(await readEngineCatalog(client)).toEqual(catalog)
    expect(client.config.count).toBe(2)
  })
})

describe("keepEngineCatalog", () => {
  test("spares the next caller the read", async () => {
    const client = clientOf(answered)
    expect(keepEngineCatalog(client, answer)).toEqual(catalog)
    expect(await readEngineCatalog(client)).toEqual(catalog)
    expect(client.config.count).toBe(0)
  })

  test.each([
    ["an error", { error: { name: "UnknownError" } }],
    ["an empty list", { data: { providers: [] } }],
  ])("keeps nothing of %s", async (_name, response) => {
    const client = clientOf(answered)
    expect(keepEngineCatalog(client, response)).toBeUndefined()
    expect(await readEngineCatalog(client)).toEqual(catalog)
    expect(client.config.count).toBe(1)
  })
})
