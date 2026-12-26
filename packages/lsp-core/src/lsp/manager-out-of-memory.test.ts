import { describe, expect, it } from "bun:test"

import { LspClient } from "./client.js"
import { OUT_OF_MEMORY_PAUSE_MS } from "./constants.js"
import { LspStartRefusedError } from "./errors.js"
import { gatedManager, SERVER, settle } from "./manager-test-support.js"

const OTHER_SERVER = { ...SERVER, command: ["other-ts-ls"] }

describe("LspManager after a server ran out of memory", () => {
  it("#given a server that ran out of memory #when it is asked for again #then it is not started for an hour, and then it is", async () => {
    const { manager, clients, clock } = gatedManager()
    const client = await manager.getClient("/root", SERVER)
    clients[0]?.die("out of memory")
    manager.invalidateClient("/root", SERVER, client)

    const { error } = await settle(manager.getClient("/root", SERVER))
    expect(error).toBeInstanceOf(LspStartRefusedError)
    expect(String(error)).toContain("can start again in 60 min")

    clock.advanceBy(OUT_OF_MEMORY_PAUSE_MS - 1)
    expect((await settle(manager.getClient("/root", SERVER))).error).toBeInstanceOf(LspStartRefusedError)
    manager.warmupClient("/root", SERVER)
    expect(clients).toHaveLength(1)

    clock.advanceBy(1)
    await manager.getClient("/root", SERVER)
    expect(clients).toHaveLength(2)
    await manager.stopAll()
  })

  it("#given a pooled server found dead of memory #when it is asked for #then no other one is started in its place", async () => {
    const { manager, clients } = gatedManager()
    await manager.getClient("/root", SERVER)
    clients[0]?.die("out of memory")

    expect((await settle(manager.getClient("/root", SERVER))).error).toBeInstanceOf(LspStartRefusedError)
    expect(clients).toHaveLength(1)
    await manager.stopAll()
  })

  it("#given a server that ran out of memory #when another project or another server is asked for #then it starts", async () => {
    const { manager, clients } = gatedManager()
    await manager.getClient("/root", SERVER)
    clients[0]?.die("out of memory")
    await settle(manager.getClient("/root", SERVER))

    await manager.getClient("/elsewhere", SERVER)
    await manager.getClient("/root", OTHER_SERVER)
    expect(clients).toHaveLength(3)
    await manager.stopAll()
  })

  it("#given a server that crashed for another reason #when it is asked for again #then a new one starts at once", async () => {
    const { manager, clients } = gatedManager()
    await manager.getClient("/root", SERVER)
    clients[0]?.die("crash")

    await manager.getClient("/root", SERVER)
    expect(clients).toHaveLength(2)
    await manager.stopAll()
  })
})

describe("LspClient.ranOutOfMemory", () => {
  it.each([
    ["Error: tsserver process has exited (exit code: null, signal: SIGABRT). Stopping the server.", true],
    ["FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory", true],
    ["Error: tsserver process has exited (exit code: null, signal: SIGTERM). Stopping the server.", false],
  ])("#given a server whose last words are %p #when it was stopped #then the answer is %p", async (words, expected) => {
    const script = `process.stderr.write(${JSON.stringify(`${words}\n`)}, () => process.exit(1))`
    const client = new LspClient(process.cwd(), { ...SERVER, command: [process.execPath, "-e", script] })
    await client.start()
    await client.stop()
    expect(client.ranOutOfMemory()).toBe(expected)
  })
})
