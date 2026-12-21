import assert from "node:assert/strict"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { z } from "zod"
import type { ParityProbe } from "./contracts"
import { phase8Turn, receipt, toolCount } from "./phase8-turn"

const statusPrefix = "Active monitors:"
const capturedPart = z.object({ type: z.string(), tool: z.string().nullable(), text: z.string().nullable() })
const capturedMessage = z.object({ id: z.string().nullable(), role: z.string(), parts: z.array(capturedPart) })
const capture = z.object({ stage: z.enum(["before", "after"]), messages: z.array(capturedMessage) })
type CapturedMessage = z.infer<typeof capturedMessage>

const isStatus = (message: CapturedMessage) => message.parts.some((part) => part.text?.startsWith(statusPrefix) === true)
const toolParts = (message: CapturedMessage | undefined) =>
  JSON.stringify(message?.parts.filter((part) => part.tool !== null) ?? null)

/** Records the native context messages before and after OMO's bridged context hook, by registration order. */
function captureWrapper(bundle: string, file: string): string {
  return [
    `import plugin from ${JSON.stringify(pathToFileURL(bundle).href)}`,
    'import { appendFileSync } from "node:fs"',
    "const part = (p) => ({ type: p.type,",
    "  tool: p.type === 'tool-call' || p.type === 'tool-result' ? JSON.stringify({ id: p.id, name: p.name ?? null, input: p.input ?? null }) : null,",
    "  text: typeof p.text === 'string' ? p.text.slice(0, 200) : null })",
    "const record = (stage) => async (event) => {",
    `  appendFileSync(${JSON.stringify(file)}, JSON.stringify({ stage, messages: event.messages.map((m) => ({`,
    "    id: m.id ?? null, role: m.role, parts: Array.isArray(m.content) ? m.content.map(part) : [] })) }) + '\\n')",
    "}",
    "export default { ...plugin, async setup(ctx) {",
    "  const before = await ctx.session.hook('context', record('before'))",
    "  const cleanup = await plugin.setup(ctx)",
    "  const after = await ctx.session.hook('context', record('after'))",
    "  return async () => { try { await after.dispose(); await cleanup?.() } finally { await before.dispose() } }",
    "} }",
  ].join("\n")
}

export const phase8TransformIdentityProbes: readonly ParityProbe[] = [
  {
    id: "transform-identity-insert",
    label: "A bridged messages.transform that inserts a message keeps every existing message id and tool part in place",
    async run(context) {
      let file = ""
      const result = await phase8Turn(context, {
        id: "transform-identity-insert",
        prompt: "Start a monitor, then finish.",
        omo: { monitor: { enabled: true } },
        prepare(sandbox) {
          file = join(sandbox.root, "context-capture.jsonl")
          writeFileSync(join(sandbox.root, "omo-plugin/server.ts"), captureWrapper(context.pluginBundle, file))
        },
        handler: () => (request) =>
          toolCount(request) === 0 && request.tools?.some((tool) => tool.function.name === "monitor")
            ? {
                kind: "tools",
                calls: [
                  {
                    id: "call_monitor",
                    name: "monitor",
                    args: { description: "phase8 identity monitor", command: "sleep 30", timeout_ms: 60000 },
                  },
                ],
              }
            : { kind: "text", text: "Transform identity fixture done." },
      })
      const captures = existsSync(file)
        ? readFileSync(file, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => capture.parse(JSON.parse(line)))
        : []
      const pairs = captures.flatMap((entry, index) => {
        const next = captures[index + 1]
        return entry.stage === "before" && next?.stage === "after" ? [{ before: entry.messages, after: next.messages }] : []
      })
      const inserted = pairs.find((pair) => pair.after.some(isStatus))
      const wire = result.requests.some((request) => JSON.stringify(request.messages).includes(statusPrefix))
      const kept = inserted?.after.filter((message) => !isStatus(message)) ?? []
      const detail = inserted && {
        beforeIDs: inserted.before.map((message) => message.id),
        afterIDs: inserted.after.map((message) => message.id),
        toolMessages: inserted.before.flatMap((message, index) =>
          message.parts.some((part) => part.tool !== null)
            ? [{ id: message.id, role: message.role, before: toolParts(message), after: toolParts(kept[index]) }]
            : [],
        ),
      }
      receipt(result, "transform-identity-receipt.json", { captures: captures.length, pairs: pairs.length, wire, detail })
      assert.equal(result.terminal, "session.execution.succeeded", "Monitor turn failed")
      assert.ok(inserted && detail, `No context request carried the monitor status message (${captures.length} captures)`)
      assert.ok(!inserted.before.some(isStatus), "The status message existed before OMO's hook: capture order is wrong")
      assert.equal(inserted.after.length, inserted.before.length + 1, "OMO's transform did not insert exactly one message")
      assert.ok(
        inserted.before.some((message) => message.id !== null),
        "Native context messages carried no ids to preserve",
      )
      assert.deepEqual(
        kept.map((message) => [message.id, message.role]),
        inserted.before.map((message) => [message.id, message.role]),
        "An existing message lost or changed its id or role, or moved, after the insert",
      )
      assert.ok(detail.toolMessages.length > 0, "No tool-call message existed to check")
      for (const entry of detail.toolMessages)
        assert.equal(entry.after, entry.before, `Tool parts of ${entry.id} changed after the insert`)
      assert.ok(wire, "The inserted message never reached the provider")
      return {
        status: "pass",
        detail: `insert kept ${detail.beforeIDs.length} message ids in order and ${detail.toolMessages.length} tool-part message(s) intact; status reached the provider`,
      }
    },
  },
]
