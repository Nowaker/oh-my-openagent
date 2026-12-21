import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"
import type { JsonObject, ParityContext, Sandbox } from "./contracts"
import { createScenarioHost, type ScenarioHost } from "./harness"
import type { ProviderHandler, ProviderRequest } from "./provider"

const sessionSchema = z.object({ data: z.object({ id: z.string() }) })
const eventSession = z.object({ sessionID: z.string() })
const toolPart = z.looseObject({
  type: z.literal("tool"),
  name: z.string(),
  state: z.looseObject({ status: z.string() }),
})
const messagesSchema = z.object({
  data: z.array(z.looseObject({ content: z.array(z.looseObject({ type: z.string() })).optional() })),
})

export type ToolPart = z.infer<typeof toolPart>

export type TurnSpec = {
  readonly id: string
  readonly prompt: string
  readonly agent?: string | null
  readonly model?: string
  readonly omo?: JsonObject
  readonly prepare?: (sandbox: Sandbox) => void | Promise<void>
  readonly handler: (project: string) => ProviderHandler
  readonly inspect?: (host: ScenarioHost, sessionID: string) => Promise<void>
}

export type TurnResult = {
  readonly sessionID: string
  readonly events: readonly string[]
  readonly terminal: string
  readonly tools: readonly ToolPart[]
  readonly requests: readonly ProviderRequest[]
  readonly root: string
  readonly project: string
}

/** Parameter name a native tool schema uses for a file path (`path` on v2, `filePath` on v1-shaped OMO tools). */
export function pathKey(request: ProviderRequest, tool: string): string {
  const schema = request.tools?.find((entry) => entry.function.name === tool)?.function["parameters"]
  const properties = z.looseObject({ properties: z.record(z.string(), z.json()) }).safeParse(schema)
  const keys = properties.success ? Object.keys(properties.data.properties) : []
  return keys.includes("filePath") ? "filePath" : "path"
}

export function toolCount(request: ProviderRequest): number {
  return request.messages.filter((message) => message.role === "tool").length
}

export async function phase8Turn(context: ParityContext, spec: TurnSpec): Promise<TurnResult> {
  let project = ""
  let handler: ProviderHandler | undefined
  await using host = await createScenarioHost(context, {
    id: spec.id,
    ...(spec.omo === undefined ? {} : { omo: spec.omo }),
    handler: (request, index, signal) => {
      handler ??= spec.handler(project)
      return handler(request, index, signal)
    },
    async prepare(sandbox) {
      project = sandbox.project
      await spec.prepare?.(sandbox)
    },
  })
  const created = await host.request("/api/session", {
    method: "POST",
    body: {
      title: spec.id,
      ...(spec.agent === null ? {} : { agent: spec.agent ?? "sisyphus" }),
      model: { providerID: "fake", id: spec.model ?? "fake-model" },
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    },
  })
  assert.equal(created.status, 200, `${spec.id}: session creation failed: ${JSON.stringify(created.body)}`)
  const sessionID = sessionSchema.parse(created.body).data.id
  const events: string[] = []
  await using finished = await host.subscribe((event) => {
    const parsed = eventSession.safeParse(event.data)
    if (!parsed.success || parsed.data.sessionID !== sessionID) return false
    events.push(event.type)
    return event.type === "session.execution.succeeded" || event.type === "session.execution.failed"
  })
  const prompted = await host.request(`/api/session/${sessionID}/prompt`, {
    method: "POST",
    body: { text: spec.prompt },
  })
  assert.equal(prompted.status, 200, `${spec.id}: prompt admission failed: ${JSON.stringify(prompted.body)}`)
  const terminal = await context.harness.within(finished.result, 120000, `${spec.id} turn`)
  await spec.inspect?.(host, sessionID)
  const response = await host.request(`/api/session/${sessionID}/message`)
  assert.equal(response.status, 200, `${spec.id}: message read failed`)
  writeFileSync(join(host.sandbox.root, "phase8-messages.json"), JSON.stringify(response.body, null, 2))
  const tools = messagesSchema
    .parse(response.body)
    .data.flatMap((message) => message.content ?? [])
    .flatMap((part) => {
      const parsed = toolPart.safeParse(part)
      return parsed.success ? [parsed.data] : []
    })
  const result: TurnResult = {
    sessionID,
    events,
    terminal: terminal.type,
    tools,
    requests: [...host.provider.requests],
    root: host.sandbox.root,
    project,
  }
  writeFileSync(
    join(host.sandbox.root, "phase8-turn.json"),
    JSON.stringify(
      { ...result, requests: result.requests.length, engine: host.info, binaryVersion: context.version },
      null,
      2,
    ) + "\n",
  )
  return result
}

export function receipt(result: TurnResult, name: string, value: unknown): void {
  writeFileSync(join(result.root, name), JSON.stringify(value, null, 2) + "\n")
}
