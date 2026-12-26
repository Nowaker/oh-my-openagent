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

class ListenedClient extends LspClient {
  firstWords(): Promise<void> {
    return new Promise((resolve) => this.proc?.stderr.once("data", () => resolve()))
  }
}

describe("LspClient.ranOutOfMemory", () => {
  const HEAP = "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory"
  const EXITED = "Error: tsserver process has exited (exit code: null, signal: SIGABRT). Stopping the server."
  const logged = (message: string) => {
    const body = JSON.stringify({ jsonrpc: "2.0", method: "window/logMessage", params: { type: 1, message } })
    return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
  }

  it.each([
    ["its own heap message, cut in two", "", [HEAP.slice(0, -12), HEAP.slice(-12)], true],
    [
      "its tsserver's heap message cut in two log messages",
      logged(`[lspserver] [tsclient] ${HEAP.slice(0, -12)}`) + logged(`[lspserver] [tsclient] ${HEAP.slice(-12)}`),
      [EXITED],
      true,
    ],
    ["its own heap message", "", [HEAP], true],
    ["its tsserver's heap message in a log message", logged(`[lspserver] [tsclient] ${HEAP}`), [EXITED], true],
    ["only the signal its tsserver ended with", logged("Using Typescript version 5"), [EXITED], false],
  ])(
    "#given a server that leaves %s #when it was stopped #then only a heap message counts",
    async (_name, stdout, stderr, expected) => {
      // The second piece follows the client's next request, so the first one has been read by then.
      const script = `
        const [first, second] = ${JSON.stringify(stderr)}
        const last = () => (second ? process.stdin.once("data", () => process.stderr.write(second, () => process.exit(1))) : process.exit(1))
        process.stdout.write(${JSON.stringify(stdout)}, () => process.stderr.write(first, last))`
      const client = new ListenedClient(process.cwd(), { ...SERVER, command: [process.execPath, "-e", script] })
      await client.start()
      await client.firstWords()
      await client.stop()
      expect(client.ranOutOfMemory()).toBe(expected)
    },
  )
})
