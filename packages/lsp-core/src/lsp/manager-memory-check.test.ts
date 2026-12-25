import { describe, expect, it } from "bun:test"

import { LspStartRefusedError } from "./errors.js"
import { gatedManager, SERVER, settle } from "./manager-test-support.js"

/** A memory check whose answer the test sets, and which records what it was asked. */
function memory() {
  const state: { reason: string | undefined; asked: (readonly string[])[] } = { reason: undefined, asked: [] }
  return {
    state,
    check: async (root: string, command: readonly string[]) => {
      state.asked.push([root, ...command])
      return state.reason
    },
  }
}

describe("LspManager with a memory check", () => {
  it("#given too little memory #when a server would start #then the caller gets the reason and nothing was started", async () => {
    const { state, check } = memory()
    state.reason = "1.1 GB free"
    const { manager, clients } = gatedManager({ memoryCheck: check })

    const { error } = await settle(manager.getClient("/root", SERVER))

    expect(error).toBeInstanceOf(LspStartRefusedError)
    expect(String(error)).toContain("1.1 GB free")
    expect(clients).toHaveLength(0)
    expect(state.asked).toEqual([["/root", ...SERVER.command]])
    await manager.stopAll()
  })

  it("#given a running server #when memory gets short #then it keeps answering without being asked about", async () => {
    const { state, check } = memory()
    const { manager, clients } = gatedManager({ memoryCheck: check })
    const first = await manager.getClient("/root", SERVER)
    state.reason = "1.1 GB free"

    expect(await manager.getClient("/root", SERVER)).toBe(first)
    expect(clients).toHaveLength(1)
    expect(state.asked).toHaveLength(1)
    await manager.stopAll()
  })

  it("#given two callers of one cold server #when both were allowed #then they share one server", async () => {
    const { manager, clients } = gatedManager({ memoryCheck: memory().check })

    const [first, second] = await Promise.all([manager.getClient("/root", SERVER), manager.getClient("/root", SERVER)])

    expect(first).toBe(second)
    expect(clients).toHaveLength(1)
    await manager.stopAll()
  })
})
