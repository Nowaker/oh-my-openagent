import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"
import type { Engine, ParityProbe, Sandbox } from "../v2-parity/contracts"
import type { createScenarioHost } from "../v2-parity/harness"
import { created, latestTool, messages, sessionGet, sessions, toolText } from "./assertions"
import { delegationConfig, prepareDelegationFixture } from "./fixtures"

/** How long each scenario's task waits for its child; undefined waits until the child ends. */
const handoffs = {
  stop: undefined,
  "stop-handoff": 600_000,
  "within-handoff": 600_000,
  "past-handoff": 1_000,
  "stop-past-handoff": 1_000,
  restart: undefined,
} as const
type Mode = keyof typeof handoffs
const modes = Object.keys(handoffs) as Mode[]
const registration = z.object({ url: z.string(), pid: z.number() })
const credential = z.object({ password: z.string() })
const notice = z.object({ metadata: z.object({ source: z.literal("subagent"), state: z.string() }), text: z.string() })

/** A foreground task waits for its child on every engine, whatever ends the wait. */
export function createNativeForegroundProbes(createHost: typeof createScenarioHost): readonly ParityProbe[] {
  return modes.map((mode) => ({
    id: `foreground-${mode}`,
    label: `Foreground OMO task ${mode}`,
    async run(context) {
      const token = randomUUID()
      const prompt = `foreground-child-${token}`
      const answer = `foreground-answer-${token}`
      const started = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      let launched = false
      let parentTurns = 0
      const handedOver = Promise.withResolvers<void>()
      await using host = await createHost(context, {
        id: `foreground-${mode}`,
        omo: {
          ...delegationConfig,
          background_task: { foregroundHandoffMs: handoffs[mode] ?? 0 },
        },
        prepare: (sandbox) => prepareDelegationFixture(sandbox, `foreground-policy-${token}`),
        async handler(request, _index, signal) {
          const users = JSON.stringify(request.messages.filter((entry) => entry.role === "user"))
          if (users.includes(prompt) && !users.includes(`parent-${token}`)) {
            started.resolve()
            if (mode !== "within-handoff")
              await Promise.race([
                release.promise,
                new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true })),
              ])
            return { kind: "text", text: answer }
          }
          if (!request.tools?.length) return { kind: "text", text: "Foreground fixture" }
          parentTurns++
          if (mode === "stop-past-handoff" && parentTurns === 2) {
            handedOver.resolve()
            await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))
          }
          if (launched) return { kind: "text", text: "The parent went on." }
          launched = true
          return {
            kind: "tools",
            calls: [
              {
                id: `launch-${token}`,
                name: "task",
                args: {
                  prompt,
                  description: "Foreground fixture",
                  load_skills: [],
                  category: "delegation-fixture",
                  run_in_background: false,
                },
              },
            ],
          }
        },
      })
      const api = async (engine: Engine, path: string, body?: unknown) => {
        const result = await context.harness.request(engine, path, body === undefined ? {} : { method: "POST", body })
        assert.ok(result.status >= 200 && result.status < 300, `${path}: HTTP ${result.status}`)
        return result.body
      }
      const parent = created.parse(
        await api(host.engine, "/api/session", {
          title: `Foreground ${mode}`,
          agent: "sisyphus",
          model: { providerID: "fake", id: "fake-model" },
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
        }),
      ).data.id
      const inspect = async (engine: Engine) => {
        const all = sessions.parse(await api(engine, "/api/session")).data
        const child = all.find((entry) => entry.parentID === parent)
        assert.ok(child, "Foreground task created no child")
        const transcript = await api(engine, `/api/session/${parent}/message`)
        const inbox = await api(engine, `/api/session/${parent}/inbox`)
        writeFileSync(
          join(host.sandbox.root, "foreground-receipt.json"),
          JSON.stringify({ mode, parent, child, transcript, inbox, parentTurns }, null, 2),
        )
        const notices = messages.parse(transcript).data.flatMap((entry) => {
          const parsed = notice.safeParse(entry)
          return parsed.success ? [parsed.data] : []
        })
        return { child, transcript, notices, queued: JSON.stringify(inbox).includes(child.id) }
      }
      await api(host.engine, `/api/session/${parent}/prompt`, { text: `parent-${token}: launch the fixture.` })
      await started.promise

      if (mode === "within-handoff") {
        await api(host.engine, `/api/experimental/session/${parent}/wait`, {})
        const { transcript, notices, queued } = await inspect(host.engine)
        assert.ok(toolText(transcript, "task").includes(answer), "The task lost its child's answer")
        assert.equal(notices.length, 0, "The answer was reported a second time")
        assert.equal(queued, false, "A second report is queued")
        return { status: "pass", detail: "answer returned once within the handoff time" }
      }

      const reportTo = (engine: Engine) =>
        context.harness.subscribeEvent(
          context,
          engine,
          (event) =>
            event.type === "session.inbox.enqueued" &&
            JSON.stringify(event.data).includes(parent) &&
            JSON.stringify(event.data).includes(answer),
        )

      if (mode === "past-handoff") {
        await api(host.engine, `/api/experimental/session/${parent}/wait`, {})
        const before = await inspect(host.engine)
        assert.ok(toolText(before.transcript, "task").includes("still working in the background"))
        assert.equal(before.notices.length, 0, "The child was reported before it finished")
        await using reported = await reportTo(host.engine)
        release.resolve()
        await reported.result
        await api(host.engine, `/api/experimental/session/${parent}/wait`, {})
        const { child, notices } = await inspect(host.engine)
        assert.equal(child["outcome"], "succeeded", "The handover ended the child")
        assert.equal(notices.length, 1, "The child's end was not reported exactly once")
        assert.ok(notices[0]?.text.includes(answer))
        assert.equal(parentTurns, 3, "The notice did not wake the parent exactly once")
        return { status: "pass", detail: "the wait ran out, the child went on and its end was reported once" }
      }

      if (mode === "stop-past-handoff") {
        await handedOver.promise
        await using stopped = await host.subscribe(
          (event) => event.type === "session.execution.interrupted" && JSON.stringify(event.data).includes(parent),
        )
        await api(host.engine, `/api/session/${parent}/interrupt`, {})
        await stopped.result
        await using reported = await reportTo(host.engine)
        release.resolve()
        await reported.result
        const before = await inspect(host.engine)
        assert.equal(sessionGet.parse(await api(host.engine, `/api/session/${parent}`)).data["outcome"], "interrupted")
        assert.equal(before.queued, true, "The stopped parent's notice is not waiting for it")
        // The next prompt is the parent's third turn only if the notice did not start one of its own.
        await api(host.engine, `/api/session/${parent}/prompt`, { text: `parent-${token}: go on.` })
        await api(host.engine, `/api/experimental/session/${parent}/wait`, {})
        const { notices } = await inspect(host.engine)
        assert.equal(parentTurns, 3, "The notice woke the stopped parent")
        assert.equal(notices.length, 1, "The parent did not find the notice exactly once")
        return { status: "pass", detail: "the notice waited for the stopped parent without waking it" }
      }

      if (mode !== "restart") {
        const running = sessions.parse(await api(host.engine, "/api/session")).data.find((s) => s.parentID === parent)
        assert.ok(running)
        await using stopped = await host.subscribe(
          (event) => event.type === "session.execution.interrupted" && JSON.stringify(event.data).includes(running.id),
        )
        await api(host.engine, `/api/session/${parent}/interrupt`, {})
        await stopped.result
        // The engine admits a child's notice before it settles the child, so nothing can arrive after these waits.
        await api(host.engine, `/api/experimental/session/${running.id}/wait`, {})
        await api(host.engine, `/api/experimental/session/${parent}/wait`, {})
        const { child, notices, queued } = await inspect(host.engine)
        assert.equal(child["outcome"], "interrupted", "The child outlived its stopped parent")
        assert.equal(sessionGet.parse(await api(host.engine, `/api/session/${parent}`)).data["outcome"], "interrupted")
        assert.equal(notices.length + Number(queued), 0, "The stopped parent was sent a notice")
        assert.equal(parentTurns, 1, "The stopped parent was woken")
        return { status: "pass", detail: "a user stop cancelled the child and left the parent stopped" }
      }

      await host.engine.stop()
      await using engine = await startManagedEngine(context.binary, host.sandbox)
      const survivor = sessions.parse(await api(engine, "/api/session")).data.find((s) => s.parentID === parent)
      assert.ok(survivor, "The child is gone after the restart")
      // Only an engine that runs every subagent in the background records a notice choice on the child. An older one
      // keeps no durable job for a foreground child, so its restart sweep abandons it and there is nothing to report.
      if (!z.object({ metadata: z.object({ subagentNotice: z.string() }) }).safeParse(survivor).success)
        return { status: "skip", detail: "this engine does not continue foreground children after a restart" }
      await using reported = await reportTo(engine)
      release.resolve()
      await reported.result
      await api(engine, `/api/experimental/session/${parent}/wait`, {})
      const { child, transcript, notices } = await inspect(engine)
      assert.equal(child["outcome"], "succeeded", "The restart cancelled the child")
      assert.equal(latestTool(transcript, "task").state.status, "error")
      assert.equal(notices.length, 1, "The child's end was not reported exactly once")
      assert.ok(notices[0]?.text.includes(answer))
      return { status: "pass", detail: "the child outlived the engine and its end was reported once" }
    },
  }))
}

/** Only a managed server continues interrupted sessions at boot; the harness's own engine is unmanaged. */
async function startManagedEngine(binary: string, sandbox: Sandbox): Promise<Engine> {
  const child = Bun.spawn([binary, "serve", "--service", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: sandbox.project,
    env: sandbox.env,
    stdin: "ignore",
    stdout: Bun.file(join(sandbox.root, "managed-stdout.log")),
    stderr: Bun.file(join(sandbox.root, "managed-stderr.log")),
  })
  const stop = async () => {
    if (child.exitCode === null) child.kill("SIGTERM")
    const forced = setTimeout(() => child.kill("SIGKILL"), 10_000)
    await child.exited
    clearTimeout(forced)
  }
  const read = <T>(schema: z.ZodType<T>): T | undefined => {
    for (const file of new Bun.Glob("**/service.json").scanSync({ cwd: sandbox.home, dot: true, absolute: true })) {
      const parsed = schema.safeParse(JSON.parse(readFileSync(file, "utf8")))
      if (parsed.success) return parsed.data
    }
    return undefined
  }
  try {
    const deadline = performance.now() + 60_000
    while (performance.now() < deadline) {
      assert.equal(child.exitCode, null, "The managed engine exited during startup")
      const endpoint = read(registration)
      const secret = read(credential)
      if (endpoint?.pid === child.pid && secret) {
        const authorization = `Basic ${btoa(`opencode:${secret.password}`)}`
        const info = await fetch(new URL("/api/info", endpoint.url), { headers: { authorization } })
        if (info.ok)
          return {
            sandbox,
            url: endpoint.url,
            password: secret.password,
            authorization,
            process: child,
            stop,
            [Symbol.asyncDispose]: stop,
          }
      }
      await Bun.sleep(100)
    }
    throw new Error("The managed engine did not become ready")
  } catch (error) {
    await stop()
    throw error
  }
}
