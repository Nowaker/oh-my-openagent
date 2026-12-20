import assert from "node:assert/strict"
import { z } from "zod"
import type { ParityProbe } from "./contracts"
import { phase8Turn, receipt, toolCount } from "./phase8-turn"
import type { ProviderRequest } from "./provider"

const unknownAgent = "phase8-no-such-agent"
const childMarker = "PHASE8_CHILD_FAIL"
const stateText = (value: unknown) => JSON.stringify(value ?? null)
const rosterSchema = z.object({
  data: z.array(z.looseObject({ id: z.string(), mode: z.string().optional(), hidden: z.boolean().optional() })),
})
// v2 leaves a defaulted session's own agent unset; the assistant message records the agent that ran.
const assistantAgents = z.object({
  data: z.array(z.looseObject({ type: z.string(), agent: z.string().optional() })),
})

function firstUserText(request: ProviderRequest): string {
  return JSON.stringify(request.messages.find((message) => message.role === "user")?.content ?? null)
}

function lastToolText(request: ProviderRequest): string {
  const tools = request.messages.filter((message) => message.role === "tool")
  return JSON.stringify(tools.at(-1)?.content ?? null)
}

export const phase8AgentProbes: readonly ParityProbe[] = [
  {
    id: "agents-unknown-subagent",
    label: "task with an unknown subagent_type fails clearly without hanging the turn",
    async run(context) {
      const result = await phase8Turn(context, {
        id: "agents-unknown-subagent",
        prompt: "Delegate to an agent that does not exist.",
        handler: () => (request) =>
          toolCount(request) === 0 && request.tools?.some((tool) => tool.function.name === "task")
            ? {
                kind: "tools",
                calls: [
                  {
                    id: "call_unknown",
                    name: "task",
                    args: {
                      description: "Unknown agent fixture",
                      prompt: "unused",
                      subagent_type: unknownAgent,
                      run_in_background: false,
                      load_skills: [],
                    },
                  },
                ],
              }
            : { kind: "text", text: "Unknown agent fixture done." },
      })
      const task = result.tools.find((tool) => tool.name === "task")
      const text = stateText(task?.state)
      receipt(result, "unknown-agent-receipt.json", { status: task?.state.status, text })
      assert.equal(result.terminal, "session.execution.succeeded", "Unknown-agent turn did not finish cleanly")
      assert.ok(task, "task tool part missing")
      assert.ok(text.includes(unknownAgent), `task result does not name the unknown agent: ${text}`)
      assert.match(text, /not found|unknown|not available|Available|does not exist|invalid/i, `unclear error: ${text}`)
      return { status: "pass", detail: `task(${unknownAgent}) answered ${task.state.status} naming the agent` }
    },
  },
  {
    id: "agents-default-sisyphus",
    label: "A session created without an agent runs Sisyphus; build and plan are not primary",
    async run(context) {
      let observed: { agent?: string | undefined; roster: z.infer<typeof rosterSchema>["data"] } | undefined
      const result = await phase8Turn(context, {
        id: "agents-default-sisyphus",
        agent: null,
        prompt: "Default agent fixture.",
        handler: () => () => ({ kind: "text", text: "Default agent fixture done." }),
        async inspect(host, sessionID) {
          const messages = await host.request(`/api/session/${sessionID}/message`)
          const roster = await host.request("/api/agent")
          observed = {
            agent: assistantAgents.parse(messages.body).data.find((message) => message.type === "assistant")?.agent,
            roster: rosterSchema.parse(roster.body).data,
          }
        },
      })
      assert.ok(observed, "Session and roster were not inspected")
      const demoted = ["build", "plan"].map((id) => {
        const entry = observed?.roster.find((agent) => agent.id === id)
        return { id, present: entry !== undefined, mode: entry?.mode, hidden: entry?.hidden }
      })
      receipt(result, "default-agent-receipt.json", { agent: observed.agent, demoted })
      assert.equal(result.terminal, "session.execution.succeeded", "Default-agent turn failed")
      assert.equal(observed.agent, "sisyphus", `the defaulted turn ran as ${observed.agent}`)
      for (const entry of demoted)
        assert.ok(
          !entry.present || entry.hidden === true || entry.mode !== "primary",
          `${entry.id} is still a visible primary agent`,
        )
      return {
        status: "pass",
        detail: `default agent sisyphus; ${demoted.map((entry) => `${entry.id}=${entry.present ? `${entry.mode ?? "?"}${entry.hidden ? "/hidden" : ""}` : "absent"}`).join(", ")}`,
      }
    },
  },
  {
    id: "background-child-error",
    label: "A background child whose provider fails reports a terminal error to background_output",
    async run(context) {
      let alias = ""
      const result = await phase8Turn(context, {
        id: "background-child-error",
        prompt: "Launch a failing background child and read its result.",
        handler: () => (request) => {
          if (firstUserText(request).includes(childMarker))
            return {
              kind: "error",
              status: 400,
              body: { error: { message: "phase8 child provider failure", type: "invalid_request_error" } },
            }
          if (!request.tools?.length) return { kind: "text", text: "Background error fixture." }
          const step = toolCount(request)
          if (step === 0)
            return {
              kind: "tools",
              calls: [
                {
                  id: "call_bg_task",
                  name: "task",
                  args: {
                    description: "Failing child fixture",
                    prompt: `${childMarker}: answer anything.`,
                    subagent_type: "explore",
                    run_in_background: true,
                    wake: "none",
                    load_skills: [],
                  },
                },
              ],
            }
          if (step === 1) {
            alias = /Background output\/cancel alias: (bg_[a-zA-Z0-9_-]+)/.exec(lastToolText(request))?.[1] ?? ""
            if (alias)
              return {
                kind: "tools",
                calls: [
                  {
                    id: "call_bg_output",
                    name: "background_output",
                    args: { task_id: alias, block: true, timeout: 60000 },
                  },
                ],
              }
          }
          return { kind: "text", text: "Background error fixture done." }
        },
      })
      const output = result.tools.find((tool) => tool.name === "background_output")
      const text = stateText(output?.state)
      const status = /Native task \S+: (\w+)/.exec(text)?.[1] ?? null
      const childFailures = result.requests.filter((request) => firstUserText(request).includes(childMarker)).length
      receipt(result, "background-error-receipt.json", { alias, status, childFailures, text })
      assert.equal(result.terminal, "session.execution.succeeded", "Parent turn did not finish")
      assert.ok(alias, `No background alias in the task result`)
      assert.ok(childFailures > 0, "The child never reached the provider")
      assert.ok(status !== null && status !== "running" && status !== "completed", `child status was ${status}: ${text}`)
      return { status: "pass", detail: `failing child ${alias} reported ${status} after ${childFailures} provider call(s)` }
    },
  },
]
