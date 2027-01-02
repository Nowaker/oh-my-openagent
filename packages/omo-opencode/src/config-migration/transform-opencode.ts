import { deepDifference } from "./deep-diff"
import { legacyMigrationHistory } from "./legacy-history"
import { acceptedLegacyValues, holdsSettings, joinedLegacyAgents } from "./legacy-values"
import { isPlainRecord, mergeRecords, withoutLegacyMetadata } from "./record-values"
import { OMO_SCHEMA_URL } from "./schema-url"
import type { DiscoveredLegacyConfigSource } from "./types"
import type {
  TransformOpenCodeSourcesInput,
  ConfigMigrationTransformResult,
  LoadedLegacyConfigSource,
} from "./transform-types"

type LoadedConfig = {
  readonly metadata: DiscoveredLegacyConfigSource
  readonly value: Record<string, unknown>
}

export const NOT_IMPORTED_PREFIX = "not imported: "
/** A file that was not moved away because nothing in it could be imported, or that came after the import. */
export const LEFT_IN_PLACE_PREFIX = "left in place, no longer read: "
/** A file managed elsewhere, such as in a dotfiles checkout. Never advise deleting it. */
export const BEHIND_LINK_PREFIX = "kept, managed through a linked folder, no longer read: "

export function leftInPlaceDiagnostic({ link, path }: Pick<DiscoveredLegacyConfigSource, "link" | "path">): string {
  return `${link === "directory" ? BEHIND_LINK_PREFIX : LEFT_IN_PLACE_PREFIX}${path}`
}

/**
 * Legacy top-level keys the current `[opencode]` view still accepts under the same name
 * (`assets/omo.schema.json` `#/definitions/opencode`), plus `models`, which predates the view
 * schema and has always been carried by this transform. Every other legacy key has no current
 * equivalent and is reported as `not imported: <key>` so no value is dropped silently (#10957), as is
 * every value the view would refuse.
 */
export const IMPORTABLE_OPENCODE_KEYS: ReadonlySet<string> = new Set([
  "agent_definitions",
  "agent_order",
  "agents",
  "auto_update",
  "babysitting",
  "background_task",
  "browser_automation_engine",
  "categories",
  "claude_code",
  "comment_checker",
  "default_mode",
  "default_run_agent",
  "disabled_agents",
  "disabled_commands",
  "disabled_hooks",
  "disabled_mcps",
  "disabled_providers",
  "disabled_skills",
  "disabled_tools",
  "experimental",
  "git_master",
  "goal",
  "hashline_edit",
  "i18n",
  "keyword_detector",
  "look_at",
  "mcp_env_allowlist",
  "model_capabilities",
  "model_fallback",
  "models",
  "monitor",
  "new_task_system_enabled",
  "non_interactive_env",
  "notification",
  "openclaw",
  "provider_models",
  "ralph_loop",
  "runtime_fallback",
  "sisyphus",
  "sisyphus_agent",
  "skills",
  "start_work",
  "team_mode",
  "telemetry",
  "tmux",
  "todo_continuation",
  "tui",
  "ulw_execute",
  "websearch",
])

type TransformedLegacyKeys = {
  readonly imported: Record<string, unknown>
  readonly notImported: readonly string[]
}

function transformLegacyKeys(value: Readonly<Record<string, unknown>>): TransformedLegacyKeys {
  const config = withoutLegacyMetadata(value)
  if (config.omo_agent !== undefined) {
    config.sisyphus_agent = config.omo_agent
    delete config.omo_agent
  }
  const joined = isPlainRecord(config.agents) ? joinedLegacyAgents(config.agents) : undefined
  if (joined !== undefined) config.agents = joined.accepted
  const known = Object.entries(config).filter(([key]) => IMPORTABLE_OPENCODE_KEYS.has(key))
  const { accepted, refused } = acceptedLegacyValues(Object.fromEntries(known))
  const unknown = Object.keys(config).filter((key) => !IMPORTABLE_OPENCODE_KEYS.has(key))
  return { imported: accepted, notImported: [...unknown, ...refused, ...(joined?.refused ?? [])].sort() }
}

type LoadedConfigWithDrops = {
  readonly configs: readonly LoadedConfig[]
  readonly notImported: readonly string[]
  readonly leftInPlace: readonly { readonly imported: boolean; readonly metadata: DiscoveredLegacyConfigSource }[]
}

function loadedConfigs(
  discovered: readonly DiscoveredLegacyConfigSource[],
  sources: readonly LoadedLegacyConfigSource[],
): LoadedConfigWithDrops {
  const metadataByPath = new Map(discovered.map((source) => [source.path, source]))
  const configs: LoadedConfig[] = []
  const notImported = new Set<string>()
  const unusable = new Set<string>()
  for (const source of sources) {
    const metadata = metadataByPath.get(source.path)
    if (metadata === undefined || metadata.kind === "migration-sidecar") continue
    if (!isPlainRecord(source.value)) {
      unusable.add(metadata.configPath)
      continue
    }
    const transformed = transformLegacyKeys(source.value)
    const usable = holdsSettings(transformed.imported)
    configs.push({ metadata, value: usable ? transformed.imported : {} })
    for (const key of transformed.notImported) notImported.add(key)
    if (transformed.notImported.length > 0 && !usable) unusable.add(metadata.configPath)
  }
  const leftInPlace = sources.flatMap(({ path }) => {
    const metadata = metadataByPath.get(path)
    if (metadata === undefined) return []
    const imported = !unusable.has(metadata.configPath)
    if (imported && metadata.link !== "directory") return []
    return [{ imported, metadata }]
  })
  return { configs, leftInPlace, notImported: [...notImported].sort() }
}

function mergedConfigs(configs: readonly LoadedConfig[]): Record<string, unknown> {
  return [...configs]
    .sort((left, right) => right.metadata.precedence - left.metadata.precedence)
    .reduce((merged, config) => mergeRecords(merged, config.value), {})
}

function documentWithHistory(
  opencode: Record<string, unknown>,
  profiles: Record<string, unknown>,
  discovered: readonly DiscoveredLegacyConfigSource[],
  sources: readonly LoadedLegacyConfigSource[],
  { leftInPlace, notImported }: Omit<LoadedConfigWithDrops, "configs">,
): ConfigMigrationTransformResult {
  const history = legacyMigrationHistory(discovered, sources)
  return {
    diagnostics: [
      ...notImported.map((key) => `${NOT_IMPORTED_PREFIX}${key}`),
      ...leftInPlace
        .filter(({ metadata }) => metadata.kind !== "migration-sidecar")
        .map(({ metadata }) => leftInPlaceDiagnostic(metadata)),
    ],
    ...(leftInPlace.length === 0
      ? {}
      : { sourcesLeftInPlace: leftInPlace.map(({ imported, metadata }) => ({ path: metadata.path, imported })) }),
    document: {
      $schema: OMO_SCHEMA_URL,
      ...(Object.keys(opencode).length === 0 ? {} : { "[opencode]": opencode }),
      ...(Object.keys(profiles).length === 0 ? {} : { profiles }),
      ...(Object.keys(history).length === 0 ? {} : { legacy_migrations: history }),
    },
  }
}

function transformUserSources(
  discovered: readonly DiscoveredLegacyConfigSource[],
  sources: readonly LoadedLegacyConfigSource[],
): ConfigMigrationTransformResult {
  const { configs, ...drops } = loadedConfigs(discovered, sources)
  const rootConfigs = configs.filter((config) => config.metadata.kind === "user-config")
  const rootByDirectory = new Map<string, Record<string, unknown>>()
  for (const root of new Set(rootConfigs.map((config) => config.metadata.baseRoot))) {
    if (root === undefined) continue
    rootByDirectory.set(root, mergedConfigs(rootConfigs.filter((config) => config.metadata.baseRoot === root)))
  }
  const profiles: Record<string, unknown> = {}
  for (const profile of new Set(configs.map((config) => config.metadata.profile))) {
    if (profile === undefined) continue
    const profileConfigs = configs.filter(
      (config) => config.metadata.kind === "profile-config" && config.metadata.profile === profile,
    )
    const differences = profileConfigs.map((config) => ({
      metadata: config.metadata,
      value: deepDifference(rootByDirectory.get(config.metadata.baseRoot ?? "") ?? {}, config.value),
    }))
    const difference = mergedConfigs(differences)
    if (Object.keys(difference).length > 0) profiles[profile] = { "[opencode]": difference }
  }
  return documentWithHistory(
    mergedConfigs(rootConfigs),
    profiles,
    discovered.filter((source) => source.projectRoot === undefined),
    sources,
    drops,
  )
}

function transformProjectSources(
  input: TransformOpenCodeSourcesInput,
  projectRoot: string,
): ConfigMigrationTransformResult {
  const discovered = input.discovered.filter((source) => source.projectRoot === projectRoot)
  const { configs, ...drops } = loadedConfigs(discovered, input.sources)
  return documentWithHistory(mergedConfigs(configs), {}, discovered, input.sources, drops)
}

export function transformOpenCodeSources(input: TransformOpenCodeSourcesInput): ConfigMigrationTransformResult {
  return input.scope.kind === "user"
    ? transformUserSources(input.discovered, input.sources)
    : transformProjectSources(input, input.scope.projectRoot)
}
