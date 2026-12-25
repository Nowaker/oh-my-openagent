import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PluginInput } from "@opencode-ai/plugin"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { releaseAllPromptAsyncReservationsForTesting } from "../../shared/prompt-async-gate"
import { HOST_NOTICE_SINK_KEY, type HostNoticeInput } from "./host-notice"
import { MonitorManager } from "./manager"

const parent = "ses_monitor_wake"
const disposals: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const dispose of disposals.splice(0)) await dispose()
  Reflect.deleteProperty(globalThis, HOST_NOTICE_SINK_KEY)
  releaseAllPromptAsyncReservationsForTesting()
})

type Prompt = { readonly noReply?: boolean; readonly parts: { readonly text: string }[] }

function rig() {
  const outputRoot = mkdtempSync(join(tmpdir(), "omo-monitor-wake-"))
  const prompts: Prompt[] = []
  let arrived = Promise.withResolvers<void>()
  const manager = new MonitorManager({
    pluginContext: unsafeTestValue<Pick<PluginInput, "client" | "directory">>({
      directory: outputRoot,
      client: { session: {
        get: async () => ({ data: { id: parent } }),
        status: async () => ({ data: {} }),
        messages: async () => ({ data: [] }),
        promptAsync: async ({ body }: { body: Prompt }) => {
          prompts.push(body)
          manager.observePart(parent, { messageID: `msg_${prompts.length}`, text: body.parts[0]?.text })
          arrived.resolve()
          return { data: {} }
        },
      } },
    }),
    deps: { outputRoot },
  })
  disposals.push(async () => {
    await manager.shutdown()
    rmSync(outputRoot, { recursive: true, force: true })
  })
  return {
    prompts, manager,
    start: (command: string) => manager.start({ command, label: "deploy log", parentSessionId: parent }),
    next: () => arrived.promise.then(() => { arrived = Promise.withResolvers<void>() }),
  }
}

function host(waits: boolean) {
  const delivered: HostNoticeInput[] = []
  const switched: unknown[] = []
  const ended = Promise.withResolvers<void>()
  Reflect.set(globalThis, HOST_NOTICE_SINK_KEY, {
    queues: true,
    deliver: async (input: HostNoticeInput) => {
      delivered.push(input)
      // Settled on the next task: the injector notes the handover once this answer is in.
      if (input.text.includes("[MONITOR ENDED]")) setImmediate(ended.resolve)
      return { kind: "accepted" }
    },
    setWake: (input: unknown) => { switched.push(input); return waits },
  })
  return { delivered, switched, ended: ended.promise }
}

test("a queued monitor's events and its end start no turn, and its end is followed to its message", async () => {
  const r = rig()
  const { id } = await r.start("read line; echo ready")
  expect(r.manager.listBackgroundItems(parent)).toMatchObject([{ id, tool: "monitor", title: "deploy log", status: "running", wake: "turn" }])
  await r.manager.stop(id)
  expect(r.manager.listBackgroundItems(parent)).toEqual([])

  const queued = await r.start("echo ready")
  expect(r.manager.setWake(parent, queued.id, "queue")).toEqual({ wake: "queue", late: false })
  while (!r.prompts.some(({ parts }) => parts[0]?.text.includes("[MONITOR ENDED]"))) await r.next()
  expect(r.prompts.every(({ noReply }) => noReply === true)).toBe(true)
  expect(r.manager.listBackgroundItems(parent)).toMatchObject([
    { id: queued.id, status: "completed", wake: "queue", resultMessageID: `msg_${r.prompts.length}` },
  ])
})

test("the host gets the choice with each event, and can still switch the ones that wait with it", async () => {
  const h = host(true)
  const r = rig()
  const { id } = await r.start("echo ready")
  await h.ended
  expect(h.delivered.every(({ wake }) => wake === "turn")).toBe(true)
  expect(r.manager.setWake(parent, id, "queue")).toEqual({ wake: "queue", late: false })
  expect(h.switched).toEqual(h.delivered.map(({ key }) => ({ sessionID: parent, key, wake: "queue" })))
  expect(r.prompts).toEqual([])
})

test("a switch after the host stored the end is late", async () => {
  const h = host(false)
  const r = rig()
  const { id } = await r.start("echo ready")
  await h.ended
  expect(r.manager.setWake(parent, id, "queue")).toEqual({ wake: "turn", late: true })
})

test("a host that cannot queue does not get a queued monitor's events", async () => {
  const delivered: unknown[] = []
  Reflect.set(globalThis, HOST_NOTICE_SINK_KEY, { deliver: async (input: unknown) => { delivered.push(input); return { kind: "accepted" } } })
  const r = rig()
  const { id } = await r.start("echo ready")
  r.manager.setWake(parent, id, "queue")
  await r.next()
  expect(delivered).toEqual([])
  expect(r.prompts[0]?.noReply).toBe(true)
})
