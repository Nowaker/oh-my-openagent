import { z } from "zod"
import packageJson from "../../../../package.json" with { type: "json" }
import { type InternalInitiatorTextPartLike, moveInternalMarkerToMetadata } from "./internal-initiator-marker"
import { PUBLISHED_PACKAGE_NAME } from "./plugin-identity"

const promptOriginSchema = z.object({
  client: z.literal(PUBLISHED_PACKAGE_NAME),
  version: z.string().regex(/^[A-Za-z0-9._+-]{1,64}$/),
  purpose: z.enum(["subagent", "helper", "review"]),
}).readonly()

export type PromptOrigin = z.infer<typeof promptOriginSchema>

const supportedClients = new WeakSet<object>()

export function registerPromptOriginClient(client: object): void {
  supportedClients.add(client)
}

export function supportsPromptOrigin(client: unknown): boolean {
  return typeof client === "object" && client !== null && supportedClients.has(client)
}

export function createPromptOrigin(purpose: PromptOrigin["purpose"]): PromptOrigin {
  return Object.freeze({ client: PUBLISHED_PACKAGE_NAME, version: packageJson.version, purpose })
}

export function parseStoredPromptOrigin(value: unknown): PromptOrigin | undefined {
  return promptOriginSchema.safeParse(value).data
}

type RoutedBody = {
  readonly agent?: string
  readonly model?: { readonly providerID: string; readonly modelID: string }
  readonly variant?: string
  readonly parts?: readonly InternalInitiatorTextPartLike[]
}

/**
 * The route of a prompt named for its own turn. The engine runs the turn on it and does not store it as the session's
 * choice, so the model stored with a child stays the one it was launched with or the one somebody else gave it.
 */
function oneTurnRoute({ agent, model, variant, parts }: RoutedBody): object {
  if (!model) return {}
  return {
    promptOptions: {
      ...(agent ? { agent } : {}),
      model: { providerID: model.providerID, modelID: model.modelID },
      ...(variant ? { variant } : {}),
    },
    ...(parts ? { parts: parts.map(moveInternalMarkerToMetadata) } : {}),
  }
}

/**
 * Applies only to an engine that takes prompt origins, the Vibeterm fork; stock opencode gets the prompt as it is.
 * `oneTurnRoute` is for work given to a child that already has a stored profile. A launch goes without it, because the
 * engine gives a new session its agent and model from that prompt.
 */
export function promptOriginDispatchOptions(
  promptOrigin: PromptOrigin | undefined,
  options: { readonly oneTurnRoute?: boolean } = {},
) {
  if (promptOrigin === undefined) return {}

  return {
    mapInputForClient<TInput extends { readonly body?: object }>(client: unknown, input: TInput): TInput {
      if (input.body === undefined || !supportsPromptOrigin(client)) return input
      return { ...input, body: { ...input.body, ...(options.oneTurnRoute ? oneTurnRoute(input.body) : {}), promptOrigin } }
    },
  }
}
