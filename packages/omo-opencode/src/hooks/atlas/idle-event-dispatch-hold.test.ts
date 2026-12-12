import { expect, test } from "bun:test"
import type { PluginInput } from "@opencode-ai/plugin"
import { createOpencodeClient } from "@opencode-ai/sdk"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { awaitWithinTestBudget } from "../../../../../test-support/test-deadline"
import { createBoulderState, writeBoulderState } from "../../features/boulder-state"
import { registerAgentName } from "../../features/claude-code-session-state"
import { createAtlasHook } from "./atlas-hook"

const cases = [
  { name: "immediate idle continuation", eventType: "session.idle", checkbox: " " },
  { name: "immediate error continuation", eventType: "session.error", checkbox: " " },
  { name: "completed Boulder nudge", eventType: "session.idle", checkbox: "x" },
]

test.each(cases)("$name reserves the real gate send before invoking the SDK", async ({ eventType, checkbox }) => {
  const directory = mkdtempSync(join(tmpdir(), "atlas-event-dispatch-"))
  const sessionID = "ses_atlas_event_dispatch"
  const planPath = join(directory, "plan.md")
  const dispatchStarted = Promise.withResolvers<number>()
  const response = Promise.withResolvers<Response>()
  let holds = 0
  const ctx: PluginInput = {
    directory,
    worktree: directory,
    project: { id: "atlas-event-dispatch", worktree: directory, time: { created: 0 } },
    experimental_workspace: { register() {} },
    serverUrl: new URL("http://localhost"),
    $: Bun.$,
    client: createOpencodeClient({
      baseUrl: "http://localhost",
      fetch: async (request) => {
        const { pathname } = new URL(request.url)
        if (pathname.endsWith("/prompt_async")) {
          dispatchStarted.resolve(holds)
          return response.promise
        }
        return Response.json(pathname.endsWith("/message") ? [] : {})
      },
    }),
  }
  const hook = createAtlasHook(ctx, {
    directory,
    idleSettleMs: 0,
    reserveOwnerWork: () => {
      holds++
      return {
        [Symbol.dispose]() {
          holds--
        },
      }
    },
  })

  try {
    registerAgentName("atlas")
    writeFileSync(planPath, `## TODOs\n- [${checkbox}] 1. Implement input parser\n`)
    writeBoulderState(directory, createBoulderState(planPath, sessionID, "atlas"))

    const event = hook.handler({ event: { type: eventType, properties: { sessionID } } })
    try {
      const earlyExit = event.then(() => {
        throw new Error("Atlas event finished without dispatching")
      })
      const heldAtSend = await awaitWithinTestBudget(
        Promise.race([dispatchStarted.promise, earlyExit]),
        "Atlas prompt dispatch",
      )
      expect(heldAtSend).toBe(1)
      expect(holds).toBe(1)
    } finally {
      response.resolve(new Response(null, { status: 204 }))
      await event
    }
    expect(holds).toBe(0)
  } finally {
    hook.dispose()
    rmSync(directory, { recursive: true, force: true })
  }
})
