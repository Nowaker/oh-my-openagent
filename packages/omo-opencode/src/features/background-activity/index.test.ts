import { expect, test } from "bun:test"
import type { BackgroundItem } from "../background-agent/background-items"
import { createBackgroundActivity } from "./index"

const item = (id: string, wake: "turn" | "queue" = "turn"): BackgroundItem => ({ id, tool: "task", title: id, startedAt: 1, status: "running", wake })

function rig() {
  const state = { items: [item("bg_1")] }
  const told: string[] = []
  let heard = Promise.withResolvers<void>()
  const activity = createBackgroundActivity({
    owners: () => [
      { listBackgroundItems: () => [], setBackgroundWake: () => undefined },
      {
        listBackgroundItems: () => state.items,
        setBackgroundWake: (_, id, wake) => (id === "bg_1" ? { wake: "turn", late: wake === "queue" } : undefined),
      },
    ],
    notify: async (sessionID) => {
      told.push(sessionID)
      heard.resolve()
    },
  })
  const list = async () => {
    const output = { items: [] as BackgroundItem[] }
    await activity.list({ sessionID: "ses_1" }, output)
    return output.items
  }
  return { state, told, activity, list, heard: () => heard.promise, rearm: () => (heard = Promise.withResolvers<void>()) }
}

test("opencode is told of a change once it has asked, and once for a burst", async () => {
  const r = rig()
  expect(await r.list()).toEqual([item("bg_1")])
  r.state.items = [item("bg_1", "queue")]
  r.activity.changed("ses_1")
  r.activity.changed("ses_1")
  await r.heard()
  expect(r.told).toEqual(["ses_1"])

  // The next change is the only other one told: the signal in between changed nothing.
  r.rearm()
  r.activity.changed("ses_1")
  r.state.items = []
  await r.heard()
  expect(r.told).toEqual(["ses_1", "ses_1"])
})

test("the owner of an item answers a switch, and an unknown item gets no answer", async () => {
  const { activity } = rig()
  const late = {}
  await activity.wake({ sessionID: "ses_1", id: "bg_1", wake: "queue" }, late)
  expect(late).toEqual({ wake: "turn", late: true })
  const unknown = {}
  await activity.wake({ sessionID: "ses_1", id: "bg_other", wake: "queue" }, unknown)
  expect(unknown).toEqual({})
})
