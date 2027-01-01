import { noticeField } from "@oh-my-opencode/utils/background-notice"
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

type Prompt = { readonly noReply?: boolean; readonly parts: { readonly text: string; readonly metadata?: unknown }[] }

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
          manager.observePart(parent, { messageID: `msg_${prompts.length}`, ...body.parts[0] })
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

type Answer = { readonly kind: "accepted" } | { readonly kind: "retry"; readonly error: string }

/** A host that answers each offer as the test says; `offered` settles with the next offer. */
function host() {
  const offers: Array<HostNoticeInput & { readonly answer: (answer: Answer) => void }> = []
  let arrived = Promise.withResolvers<void>()
  Reflect.set(globalThis, HOST_NOTICE_SINK_KEY, {
    queues: true,
    deliver: (input: HostNoticeInput) => new Promise<Answer>((answer) => {
      offers.push({ ...input, answer })
      arrived.resolve()
    }),
  })
  return {
    offers,
    async offered() {
      while (offers.length === 0) await arrived.promise
      arrived = Promise.withResolvers<void>()
      const offer = offers.shift()
      if (!offer) throw new Error("no offer")
      return offer
    },
  }
}

test("a queued monitor's events and its end start no turn, and its end is followed to its message", async () => {
  const r = rig()
  const { id } = await r.start("read line; echo ready")
  expect(r.manager.listBackgroundItems(parent)).toMatchObject([{ id, tool: "monitor", title: "deploy log", status: "running", wake: "turn" }])
  await r.manager.stop(id)
  expect(r.manager.listBackgroundItems(parent)).toEqual([])

  const queued = await r.start("echo ready")
  expect(r.manager.setWake(parent, queued.id, "queue")).toEqual({ wake: "queue", late: false })
  while (!r.prompts.some(({ parts }) => parts[0]?.text.includes("\nstatus: ended"))) await r.next()
  expect(r.prompts.every(({ noReply }) => noReply === true)).toBe(true)
  expect(r.manager.listBackgroundItems(parent)).toMatchObject([
    { id: queued.id, status: "completed", wake: "queue", wakeFixed: true, resultMessageID: `msg_${r.prompts.length}` },
  ])
})

test("a monitor a person stops is gone, and the agent is told who ended it, without a turn when it is queued", async () => {
  const r = rig()
  const { id } = await r.start("sleep 30")
  r.manager.setWake(parent, id, "queue")
  expect(await r.manager.stopBackgroundItem("ses_other", id)).toBeUndefined()
  expect(r.manager.listBackgroundItems(parent)).toMatchObject([{ id, status: "running" }])

  expect(await r.manager.stopBackgroundItem(parent, id)).toBe(true)
  while (r.prompts.length === 0) await r.next()
  expect(r.prompts.map(({ noReply }) => noReply)).toEqual([true])
  expect(noticeField(r.prompts[0]?.parts[0]?.text ?? "", "status")).toBe("stopped by the user")
  expect(noticeField(r.prompts[0]?.parts[0]?.text ?? "", "monitor")).toBe("deploy log")
  expect(r.manager.listBackgroundItems(parent)).toMatchObject([{ id, status: "cancelled", wake: "queue", resultMessageID: "msg_1" }])
  expect(await r.manager.stopBackgroundItem(parent, id)).toBeUndefined()
})

test("a monitor a person stops by name reports without a turn, unless they had switched it to start one", async () => {
  const r = rig()
  const quiet = await r.start("sleep 30")
  expect(r.manager.setWake(parent, quiet.id, "queue", true)).toEqual({ wake: "queue", late: false })
  await r.manager.stopBackgroundItem(parent, quiet.id)
  while (r.prompts.length < 1) await r.next()

  const chosen = await r.start("sleep 30")
  r.manager.setWake(parent, chosen.id, "turn")
  expect(r.manager.setWake(parent, chosen.id, "queue", true)).toEqual({ wake: "turn", late: false })
  await r.manager.stopBackgroundItem(parent, chosen.id)
  while (r.prompts.length < 2) await r.next()
  expect(r.prompts.map(({ noReply }) => noReply === true)).toEqual([true, false])
})

test("a switch while the end is offered, after it was refused, and while it is offered again is too late", async () => {
  const h = host()
  const r = rig()
  // Prints nothing, so its end is the only batch.
  const { id } = await r.start("true")
  const late = { wake: "turn", late: true } as const

  const first = await h.offered()
  expect(r.manager.setWake(parent, id, "queue")).toEqual(late)
  expect(r.manager.listBackgroundItems(parent)).toMatchObject([{ id, wake: "turn", wakeFixed: true }])
  first.answer({ kind: "retry", error: "the inbox is busy" })
  await Bun.sleep(0)
  expect(r.manager.setWake(parent, id, "queue")).toEqual(late)

  const again = await h.offered()
  expect(r.manager.setWake(parent, id, "queue")).toEqual(late)
  expect([again.key, again.wake]).toEqual([first.key, "turn"])
  again.answer({ kind: "accepted" })
  expect(r.prompts).toEqual([])
})

test("a switch applies to the batches not offered yet, and a refused one keeps the choice it was offered with", async () => {
  const h = host()
  const r = rig()
  const { id } = await r.start("echo ready; read line")
  const first = await h.offered()
  expect(first.wake).toBe("turn")
  expect(r.manager.setWake(parent, id, "queue")).toEqual({ wake: "queue", late: false })
  first.answer({ kind: "retry", error: "the inbox is busy" })

  const again = await h.offered()
  expect([again.key, again.wake]).toEqual([first.key, "turn"])
  again.answer({ kind: "accepted" })
  for (;;) {
    const next = await h.offered()
    expect(next.wake).toBe("queue")
    next.answer({ kind: "accepted" })
    if (next.text.includes("\nstatus: ended")) break
  }
  expect(r.manager.setWake(parent, id, "turn")).toEqual({ wake: "queue", late: true })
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
