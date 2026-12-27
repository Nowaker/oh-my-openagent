import { describe, expect, it } from "bun:test"

import { LspClient } from "./client.js"
import { SERVER } from "./manager-test-support.js"
import { NATIVE_TYPESCRIPT_SETTINGS } from "./transport-protocol.js"
import type { ResolvedServer } from "./types.js"

/** Asks for the settings TypeScript 7 asks for, and writes the answer and the settings it is sent to stderr. */
const SERVER_THAT_ASKS = `
  const send = (message) => {
    const body = JSON.stringify({ jsonrpc: "2.0", ...message })
    process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\\r\\n\\r\\n" + body)
  }
  const told = {}
  const handle = (raw) => {
    const { id, method, result } = JSON.parse(raw)
    if (method === "initialize") send({ id, result: { capabilities: {} } })
    if (method === "initialized") {
      const sections = ["js/ts", "typescript", "javascript", "editor"]
      send({ id: "settings", method: "workspace/configuration", params: { items: sections.map((section) => ({ section })) } })
    }
    if (method === "workspace/didChangeConfiguration") told.sent = raw
    if (id === "settings") told.answered = result
    if (method === "shutdown") send({ id, result: null })
    if (method === "exit") process.exit(0)
    if (told.sent && told.answered) process.stderr.write(JSON.stringify(told), () => delete told.sent)
  }
  let input = Buffer.alloc(0)
  process.stdin.on("data", (chunk) => {
    input = Buffer.concat([input, chunk])
    for (;;) {
      const end = input.indexOf("\\r\\n\\r\\n")
      if (end < 0) return
      const next = end + 4 + Number(/Content-Length: (\\d+)/i.exec(input.subarray(0, end).toString())[1])
      if (input.length < next) return
      const message = input.subarray(end + 4, next).toString()
      input = input.subarray(next)
      handle(message)
    }
  })`

class ListenedClient extends LspClient {
  firstWords(): Promise<string> {
    return new Promise((resolve) => this.proc?.stderr.once("data", (chunk) => resolve(String(chunk))))
  }
}

async function toldTo(server: ResolvedServer): Promise<{ sent: string; answered: unknown }> {
  const client = new ListenedClient(process.cwd(), { ...server, command: [process.execPath, "-e", SERVER_THAT_ASKS] })
  await client.start()
  try {
    const words = client.firstWords()
    await client.initialize()
    return JSON.parse(await words)
  } finally {
    await client.stop()
  }
}

describe("the settings a server gets from LspClient", () => {
  it("#given TypeScript 7's own server #when it starts #then answer and message both turn its downloads off", async () => {
    const { sent, answered } = await toldTo({ ...SERVER, settings: NATIVE_TYPESCRIPT_SETTINGS })

    const off = { disableAutomaticTypeAcquisition: true }
    expect(JSON.parse(sent).params.settings).toEqual({ json: { validate: { enable: true } }, typescript: off })
    expect(answered).toEqual([{}, off, {}, {}])
  })

  it("#given any other server #when it starts #then it hears nothing about TypeScript", async () => {
    const { sent, answered } = await toldTo(SERVER)

    const params = '{"settings":{"json":{"validate":{"enable":true}}}}'
    expect(sent).toBe(`{"jsonrpc":"2.0","method":"workspace/didChangeConfiguration","params":${params}}`)
    expect(answered).toEqual([{}, {}, {}, {}])
  })
})
