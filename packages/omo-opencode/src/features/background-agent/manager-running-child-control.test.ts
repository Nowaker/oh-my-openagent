import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PluginInput } from "@opencode-ai/plugin"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { releasePromptAsyncReservation } from "../../shared/prompt-async-gate"
import { BackgroundManager } from "./manager"

const fixtures: Array<{ manager: BackgroundManager; directory: string }> = []

afterEach(async () => {
  for (const { manager, directory } of fixtures.splice(0)) {
    await manager.shutdown()
    rmSync(directory, { recursive: true, force: true })
  }
})

function fixture(controlEnabled = true) {
  const directory = mkdtempSync(join(tmpdir(), "omo-running-control-"))
  const parentSessionId = `ses_${crypto.randomUUID()}`
  const childSessionId = `ses_${crypto.randomUUID()}`
  const started = Promise.withResolvers<string>()
  const nextPrompt = Promise.withResolvers<string>()
  const promptIDs: string[] = []
  const directions: string[] = []
  const interruptions: string[] = []
  const fullAborts: string[] = []
  const lookupStarted = Promise.withResolvers<void>()
  const interruptStarted = Promise.withResolvers<void>()
  const gates: {
    lookup?: PromiseWithResolvers<boolean>
    interrupt?: PromiseWithResolvers<"interrupted" | "stale">
  } = {}
  const manager = new BackgroundManager({
    pluginContext: unsafeTestValue<PluginInput>({
      directory,
      activeChildRun: controlEnabled ? {
        version: 1,
        newOriginMessageID: () => `msg_${crypto.randomUUID()}`,
        current: async (target: { originMessageID: string }) => {
          lookupStarted.resolve()
          if (gates.lookup && !await gates.lookup.promise) return undefined
          return promptIDs.at(-1) === target.originMessageID ? { runID: "original-native-run" } : undefined
        },
        message: async (input: { text: string }) => {
          directions.push(input.text)
          return { status: "consumed" }
        },
        interrupt: async (target: { runID: string }) => {
          interruptions.push(target.runID)
          interruptStarted.resolve()
          return { status: await (gates.interrupt?.promise ?? "interrupted") }
        },
      } : undefined,
      client: {
        session: {
          create: async () => ({ data: { id: childSessionId } }),
          get: async ({ path }: { path: { id: string } }) => ({ data: { id: path.id } }),
          update: async () => ({}),
          status: async () => ({ data: {} }),
          messages: async () => ({ data: [] }),
          abort: async ({ path }: { path: { id: string } }) => {
            fullAborts.push(path.id)
            return {}
          },
          promptAsync: async ({ body }: { body: { messageID?: string } }) => {
            const origin = body.messageID ?? "unanchored"
            promptIDs.push(origin)
            if (promptIDs.length === 1) started.resolve(origin)
            else nextPrompt.resolve(origin)
            return {}
          },
        },
      },
    }),
    config: { defaultConcurrency: 1 },
    enableParentSessionNotifications: false,
  })
  fixtures.push({ manager, directory })
  const launch = () =>
    manager.launch({
      parentSessionId,
      parentMessageId: "msg_parent",
      agent: "explore",
      description: "benign control fixture",
      prompt: "original task",
      wake: "none",
    })
  const followup = { sessionId: childSessionId, prompt: "redirect", parentSessionId, parentMessageId: "msg_followup" }
  return { manager, parentSessionId, childSessionId, launch, started, nextPrompt, promptIDs, directions, interruptions,
    fullAborts, lookupStarted, interruptStarted, gates, followup }
}

describe("managed background run provenance", () => {
  test("gives its launch and later continuation separate native origins under the same task and session", async () => {
    // given
    const { manager, launch, started, nextPrompt, childSessionId, parentSessionId } = fixture()
    const original = await launch()
    const launchOrigin = await started.promise
    await manager.cancelTask(original.id, { skipNotification: true })
    releasePromptAsyncReservation(childSessionId, "background-agent-launch")

    // when
    const resumed = await manager.resume({
      sessionId: childSessionId,
      parentSessionId,
      parentMessageId: "msg_followup",
      prompt: "redirect",
    })

    // then
    expect(launchOrigin).toMatch(/^msg_/)
    const resumeOrigin = await nextPrompt.promise
    expect(resumeOrigin).toMatch(/^msg_/)
    expect(resumeOrigin).not.toBe(launchOrigin)
    expect(resumed.id).toBe(original.id)
    expect(resumed.sessionId).toBe(childSessionId)
  })

  test("routes only exact owned active directions without changing identity, wake, or launch count", async () => {
    const { manager, launch, started, followup, directions, promptIDs, fullAborts } = fixture()
    const launched = await launch()
    await started.promise
    const task = manager.getTask(launched.id)
    if (!task) throw new Error("Missing running task")
    await expect(manager.deliverToRunningChild({ ...followup, parentSessionId: "another_parent" })).rejects.toThrow()

    const directed = await manager.deliverToRunningChild({ ...followup, wake: "each" })

    expect(directed).toBe(task)
    expect(directions).toEqual(["redirect"])
    expect(promptIDs).toHaveLength(1)
    expect(fullAborts).toEqual([])
    expect(task.wake).toBe("none")
    expect(manager.hasActiveChildTasks(task.parentSessionId)).toBe(true)
  })

  test("reports a naturally stale target without calling message or restarting the child", async () => {
    const { manager, launch, started, gates, lookupStarted, followup, promptIDs, directions } = fixture()
    await launch()
    await started.promise
    gates.lookup = Promise.withResolvers<boolean>()
    const call = manager.deliverToRunningChild(followup)
    await lookupStarted.promise
    gates.lookup.resolve(false)

    await expect(call).rejects.toThrow("no longer accepting directions")
    expect(promptIDs).toHaveLength(1)
    expect(directions).toEqual([])
  })

  test("competing interrupts share one stop and the same task redirects without a terminal wake", async () => {
    const { manager, launch, started, followup, gates, interruptStarted, nextPrompt, interruptions, fullAborts } = fixture()
    const launched = await launch()
    await started.promise
    const task = manager.getTask(launched.id)
    if (!task) throw new Error("Missing running task")
    gates.interrupt = Promise.withResolvers<"interrupted" | "stale">()
    const first = manager.interruptChildRun(task.id, followup.parentSessionId)
    await interruptStarted.promise

    const second = manager.interruptChildRun(task.id, followup.parentSessionId)
    await expect(manager.resume(followup)).rejects.toThrow("still settling")
    gates.interrupt.resolve("interrupted")
    expect(await Promise.all([first, second])).toEqual([task, task])
    expect(interruptions).toEqual(["original-native-run"])
    expect(fullAborts).toEqual([])
    expect(task.status).toBe("awaiting-followup")
    expect(manager.hasActiveChildTasks(task.parentSessionId)).toBe(false)
    expect(manager.getPendingNotifications(task.parentSessionId)).toEqual([])
    expect(manager.listUnfinishedTasks()).toContain(task)

    const resumed = await manager.resume({ ...followup, wake: "each" })
    expect(await nextPrompt.promise).toBe(resumed.originMessageID)
    expect(resumed).toBe(task)
    expect(resumed.status).toBe("running")
    expect(resumed.wake).toBe("none")
  })

  test("an older worker refuses controls without falling back to prompt or session abort", async () => {
    const { manager, launch, started, followup, promptIDs, fullAborts } = fixture(false)
    const launched = await launch()
    await started.promise
    const task = manager.getTask(launched.id)
    if (!task) throw new Error("Missing running task")

    await expect(manager.interruptChildRun(task.id, followup.parentSessionId)).rejects.toThrow("does not expose")
    await expect(manager.deliverToRunningChild(followup)).rejects.toThrow("does not expose")

    expect(promptIDs).toHaveLength(1)
    expect(fullAborts).toEqual([])
    expect(task.status).toBe("running")
  })
})
