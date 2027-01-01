import type { LoadedSkill } from "../features/opencode-skill-loader/types"
import type { PluginContext } from "./types"

export type RuntimeHostSkills = { paths?: string[]; urls?: string[] }

/** Per plugin client, the config object opencode hands every `config` hook in turn and then runs on. */
const runtimeConfigs = new WeakMap<object, { readonly skills?: unknown }>()

/** Keep the config this plugin's `config` hook was given; hooks of later plugins still add to the same object. */
export function rememberRuntimeConfig(client: unknown, config: { readonly skills?: unknown }): void {
  if (typeof client === "object" && client !== null) runtimeConfigs.set(client, config)
}

/** Whether this client's `config` hook has run, so its runtime config is known. */
export function hasRuntimeConfig(client: object): boolean {
  return runtimeConfigs.has(client)
}

/**
 * Read `skills` from opencode's merged runtime config.
 * This includes skill source paths that other plugins add to the merged config
 * through their `config` hooks, which the on-disk config reader cannot see.
 *
 * It comes from the object our own `config` hook was given. An opencode whose
 * `/config` answers with the config files alone leaves those paths out, so the
 * plugin client is asked only when the hook has not run.
 *
 * MUST only be called after server startup (e.g. at tool-execute time). Calling
 * it during plugin load deadlocks: the plugin's `server()` runs inside the
 * config/plugin initialization, so a roundtrip back to `/config` waits on an
 * initialization that cannot complete until `server()` returns.
 *
 * Returns undefined on any failure so callers can fall back to base skills.
 */
export async function readRuntimeHostSkills(client: PluginContext["client"]): Promise<RuntimeHostSkills | undefined> {
  try {
    const loaded = runtimeConfigs.get(client)
    const skills = loaded
      ? loaded.skills
      : ((await client.config.get()) as { data?: { skills?: unknown } }).data?.skills
    if (skills && typeof skills === "object") {
      return skills as RuntimeHostSkills
    }
  } catch {
    // Fall back to base skills in the caller.
  }
  return undefined
}

/**
 * Build a lazily-evaluated, cached resolver for the skill list used by
 * `skill_mcp`.
 *
 * The base skill list is built during plugin load, before any plugin's `config`
 * hook runs, so it cannot see skill source paths that other plugins add to the
 * merged config at load time. Reading the merged config requires a server
 * roundtrip that deadlocks during plugin load, so the fetch is deferred to the
 * first `skill_mcp` call (after startup) and cached. On any failure the base
 * skills are returned unchanged.
 *
 * The skill tool asks while the plugin still loads. That answer is kept only
 * until `isRuntimeConfigKnown`, or it would hide what `config` hooks add for good.
 */
export function createRuntimeSkillsResolver(args: {
  baseSkills: LoadedSkill[]
  readRuntimeHostSkills: () => Promise<RuntimeHostSkills | undefined>
  buildMergedSkills: (hostSkills: RuntimeHostSkills) => Promise<LoadedSkill[]>
  isRuntimeConfigKnown?: () => boolean
}): () => Promise<LoadedSkill[]> {
  const {
    baseSkills,
    readRuntimeHostSkills: readHostSkills,
    buildMergedSkills,
    isRuntimeConfigKnown = () => true,
  } = args
  let inflight: Promise<LoadedSkill[]> | undefined
  let isEarly = false

  const resolve = async (): Promise<LoadedSkill[]> => {
    const hostSkills = await readHostSkills()
    if (!hostSkills) return baseSkills
    try {
      return await buildMergedSkills(hostSkills)
    } catch {
      return baseSkills
    }
  }

  return () => {
    if (!inflight || (isEarly && isRuntimeConfigKnown())) {
      isEarly = !isRuntimeConfigKnown()
      inflight = resolve()
    }
    return inflight
  }
}
