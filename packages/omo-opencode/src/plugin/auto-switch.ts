import { z } from "zod"
import type { PluginInstance } from "./types"
import { getAgentConfigKey } from "../shared/agent-display-names"

const routeSchema = z.object({
  agent: z.string().min(1),
  providerID: z.string(),
  modelID: z.string(),
  variant: z.string(),
})

// The route a session leaves, at whatever effort it runs, or with none set.
const sourceSchema = routeSchema.extend({ variant: z.string().nullable() })

const proposalSchema = z.object({
  version: z.literal(1),
  sessionID: z.string().min(1),
  source: sourceSchema,
  target: routeSchema,
})

const contextInputSchema = z.object({
  autoSwitch: z.object({
    version: z.literal(1),
    preferred: sourceSchema,
    effective: routeSchema,
  }),
})

type Route = Readonly<z.infer<typeof routeSchema>>
type SourceRoute = Readonly<z.infer<typeof sourceSchema>>
type AgentConfig = Parameters<NonNullable<PluginInstance["config"]>>[0]["agent"]
type AgentPin = { readonly model: string; readonly variant: string }
export type PrepareAutoSwitch = (input: unknown, output: { decision?: "allow" | "deny" }) => Promise<void>

// The family, whatever its version: prepare() accepts only the version each agent is registered with. The effort a
// session runs at is its own choice and says nothing against the move; the one it moves to is exact.
const OPUS = /^claude-opus-\d+(?:-\d{1,2})?$/
const SOL = /^gpt-\d+(?:\.\d+)?-sol$/

function isOpus(route: SourceRoute): boolean {
  return route.providerID === "anthropic" && OPUS.test(route.modelID)
}

function isSol(route: SourceRoute): boolean {
  return route.providerID === "openai" && SOL.test(route.modelID)
}

const REVERSE_SOL_VARIANTS: ReadonlySet<string | null> = new Set(["medium", "high", "xhigh", "max"])

function qualifiedRolePair(source: SourceRoute, target: Route) {
  if (isOpus(source) && isSol(target) && (target.variant === "medium" || target.variant === "xhigh")) {
    return { source: "sisyphus", target: "hephaestus" }
  }
  if (isSol(source) && REVERSE_SOL_VARIANTS.has(source.variant) && isOpus(target) && target.variant === "high") {
    return { source: "hephaestus", target: "sisyphus" }
  }
  return undefined
}

function isQualifiedHop(source: SourceRoute, target: Route, allowModelOnly: boolean): boolean {
  const pair = qualifiedRolePair(source, target)
  if (!pair) return false
  if (allowModelOnly && source.agent === target.agent) return true
  return getAgentConfigKey(source.agent) === pair.source && getAgentConfigKey(target.agent) === pair.target
}

export function readAutoSwitchContext(input: unknown) {
  const hookInput = contextInputSchema.safeParse(input)
  if (!hookInput.success) return undefined
  const context = hookInput.data.autoSwitch
  const { preferred, effective } = context
  return isQualifiedHop(preferred, effective, true) ? context : undefined
}

export function readEffectiveAutoSwitchRoute(input: unknown): Route | undefined {
  return readAutoSwitchContext(input)?.effective
}

export function createAutoSwitchPolicy(canPrepareSession: (sessionID: string) => boolean) {
  let primaryAgents = new Map<string, AgentPin>()
  function runsRegisteredModel(route: SourceRoute): boolean {
    return primaryAgents.get(route.agent)?.model === `${route.providerID}/${route.modelID}`
  }

  return {
    configure(agents: AgentConfig): void {
      const pins = new Map<string, AgentPin>()
      for (const [name, agent] of Object.entries(agents ?? {})) {
        if (
          agent?.mode === "primary" &&
          !agent.disable &&
          agent.hidden !== true &&
          typeof agent.prompt === "string" &&
          agent.prompt.length > 0 &&
          typeof agent.model === "string" &&
          typeof agent.variant === "string"
        ) {
          pins.set(name, { model: agent.model, variant: agent.variant })
        }
      }
      primaryAgents = pins
    },
    async prepare(input: unknown, output: Parameters<PrepareAutoSwitch>[1]): Promise<void> {
      const proposal = proposalSchema.safeParse(input)
      if (!proposal.success) {
        output.decision = "deny"
        return
      }
      const { sessionID, source, target } = proposal.data
      output.decision =
        runsRegisteredModel(source) &&
        runsRegisteredModel(target) &&
        primaryAgents.get(target.agent)?.variant === target.variant &&
        isQualifiedHop(source, target, false) &&
        canPrepareSession(sessionID)
          ? "allow"
          : "deny"
    },
  }
}
