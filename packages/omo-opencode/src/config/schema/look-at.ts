import { z } from "zod"

export const LOOK_AT_DEFAULT_MODELS = ["configured", "caller_provider", "both_providers"] as const

/**
 * Of 274 look_at calls from Nov 18, 2026 to Jan 2, 2027, every healthy one answered within 122 s. Four took longer: two
 * stalls of 7 minutes and two calls that waited over an hour for an account.
 */
export const DEFAULT_LOOK_AT_TIMEOUT_SECONDS = 180

export const LookAtConfigSchema = z
  .object({
    default_models: z
      .enum(LOOK_AT_DEFAULT_MODELS)
      .optional()
      .describe(
        'Who looks when a look_at call names neither models nor provider. configured (default): the multimodal-looker model OmO is set to. caller_provider: the multimodal-looker pin in provider_models of the provider the calling session runs on. both_providers: the OpenAI and the Anthropic pin at once, reported together. Counts from the next call on, without a restart.',
      ),
    project_defaults: z
      .array(
        z
          .object({
            path: z.string().regex(/^(?:~$|~\/|\/|[A-Za-z]:[\\/])/, "expected an absolute path or ~/..."),
            default_models: z.enum(LOOK_AT_DEFAULT_MODELS),
          })
          .strict(),
      )
      .optional()
      .describe(
        'default_models for single projects, such as { "path": "~/projects/shop", "default_models": "both_providers" }. A row counts for sessions in that folder and below it, Git worktrees of it included wherever they lie; the innermost folder wins, and every other project gets look_at.default_models. Counts from the next call on, without a restart.',
      ),
    timeout_seconds: z
      .number()
      .int()
      .min(60)
      .max(3600)
      .optional()
      .describe(
        `Seconds each model may take, counted from the call, before it is stopped and reported as timed out (default ${DEFAULT_LOOK_AT_TIMEOUT_SECONDS}, at least 60: that a model failed for good is only certain after half a minute). Counts from the next call on, without a restart.`,
      ),
  })
  .strict()

export type LookAtConfig = z.infer<typeof LookAtConfigSchema>
