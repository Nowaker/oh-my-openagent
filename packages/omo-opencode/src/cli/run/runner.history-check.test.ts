import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn, type Mock } from "bun:test"
import { releaseAllPromptAsyncReservationsForTesting } from "../../shared/prompt-async-gate"
import { isolateTelemetryEnv } from "../../../../../test-support/telemetry-env.test-helpers"
import { preserveModuleMocksForTestFile } from "../../testing/module-mock-lifecycle"
import type * as runnerModuleType from "./runner"

async function* createEmptyEventStream(): AsyncIterable<unknown> {}

const prompted: string[] = []

mock.module("../../plugin-config", () => ({
  loadPluginConfig: () => ({ telemetry: false }),
}))
mock.module("./server-connection", () => ({
  createServerConnection: async () => ({
    client: {
      event: { subscribe: async () => ({ stream: createEmptyEventStream() }) },
      session: {
        create: async () => ({ data: { id: "ses_new" } }),
        get: async (input: { path: { id: string } }) => ({ data: { id: input.path.id } }),
        messages: async () => ({ error: { name: "BadRequest" } }),
        promptAsync: async (input: { path: { id: string } }) => {
          prompted.push(input.path.id)
          return {}
        },
      },
    },
    cleanup: () => {},
  }),
}))
mock.module("./poll-for-completion", () => ({ pollForCompletion: async () => 0 }))
mock.module("./prompt-start", () => ({ waitForPromptStart: async () => {} }))
mock.module("./agent-profile-colors", () => ({ loadAgentProfileColors: async () => ({}) }))
mock.module("./stdin-suppression", () => ({ suppressRunInput: () => () => {} }))
preserveModuleMocksForTestFile(import.meta.url)

const runnerModulePath = ["./runner?history", "check"].join("-")
const { run }: typeof runnerModuleType = await import(runnerModulePath)

describe("omo run and the prompt gate's history check", () => {
  let restoreTelemetryEnv: () => void
  let errors: Mock<typeof console.error>

  beforeEach(() => {
    restoreTelemetryEnv = isolateTelemetryEnv()
    errors = spyOn(console, "error").mockImplementation(() => {})
    prompted.length = 0
  })

  afterEach(() => {
    errors.mockRestore()
    releaseAllPromptAsyncReservationsForTesting()
    restoreTelemetryEnv()
  })

  afterAll(() => {
    mock.restore()
  })

  it("#given a new session whose history cannot be read #when omo run starts #then the prompt is sent", async () => {
    // when
    const exitCode = await run({ message: "test" })

    // then
    expect(prompted).toEqual(["ses_new"])
    expect(exitCode).toBe(0)
  })

  it("#given --session-id names a session whose history cannot be read #when omo run starts #then nothing is sent and the run fails", async () => {
    // when
    const exitCode = await run({ message: "test", sessionId: "ses_existing" })

    // then
    expect(prompted).toEqual([])
    expect(exitCode).toBe(1)
    expect(errors.mock.calls.flat().join("\n")).toContain("history-unknown")
  })
})
