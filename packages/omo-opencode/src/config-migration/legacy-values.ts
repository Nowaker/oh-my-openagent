import { pruneInvalidConfigPaths, type PruneValidator } from "@oh-my-opencode/omo-config-core"
import { AGENT_NAME_MAP } from "@oh-my-opencode/utils/migration/agent-names"

import { OhMyOpenCodeConfigSchema } from "../config/schema/oh-my-opencode-config"
import { equalValues } from "./deep-diff"
import { copyRecord, isPlainRecord } from "./record-values"

type LegacyValues = {
  readonly accepted: Record<string, unknown>
  /** What was left out, by dotted key, with the reason but never the value. */
  readonly refused: readonly string[]
}

const validate: PruneValidator = (candidate) => {
  const parsed = OhMyOpenCodeConfigSchema.safeParse(candidate)
  return parsed.success ? { success: true } : { success: false, issues: parsed.error.issues }
}

/** Takes only the values the OpenCode view accepts: an invalid one would be ignored at every start after the import. */
export function acceptedLegacyValues(values: Readonly<Record<string, unknown>>): LegacyValues {
  const accepted: Record<string, unknown> = {}
  const refused: string[] = []
  for (const [key, value] of Object.entries(values)) {
    const checked = validate({ [key]: value })
    if (checked.success) {
      accepted[key] = value
      continue
    }
    const pruned = pruneInvalidConfigPaths({ [key]: value }, checked.issues, validate)
    if (pruned.ok) accepted[key] = pruned.config[key]
    refused.push(...(pruned.dropped.length === 0 ? [key] : pruned.dropped.map((entry) => entry.key)))
  }
  return { accepted, refused: refused.map((key) => `${key} (invalid value)`) }
}

function addMissing(
  kept: Record<string, unknown>,
  other: Readonly<Record<string, unknown>>,
  path: string,
  skipped: string[],
): void {
  for (const [key, value] of Object.entries(other)) {
    const current = kept[key]
    if (!Object.hasOwn(kept, key)) kept[key] = value
    else if (isPlainRecord(current) && isPlainRecord(value)) addMissing(current, value, `${path}.${key}`, skipped)
    else if (!equalValues(current, value)) skipped.push(`${path}.${key}`)
  }
}

/**
 * Agents under their current names, with only the values that work. Two spellings of one name are joined: the current
 * spelling wins, then the one written first, and a setting that loses is named.
 */
export function joinedLegacyAgents(agents: Readonly<Record<string, unknown>>): LegacyValues {
  const accepted: Record<string, unknown> = {}
  const refused: string[] = []
  // Checked before they are joined, so that an invalid value never displaces a valid one.
  const named = Object.entries(agents).flatMap(([written, value]) => {
    const name = AGENT_NAME_MAP[written.toLowerCase()] ?? AGENT_NAME_MAP[written] ?? written
    const checked = acceptedLegacyValues({ agents: { [name]: value } })
    refused.push(...checked.refused.map((key) => key.replace(`agents.${name}`, () => `agents.${written}`)))
    const valid = isPlainRecord(checked.accepted.agents) ? checked.accepted.agents[name] : undefined
    return valid === undefined ? [] : [{ name, value: valid, written }]
  })
  for (const { name, value, written } of [
    ...named.filter((agent) => agent.written === agent.name),
    ...named.filter((agent) => agent.written !== agent.name),
  ]) {
    const current = accepted[name]
    const skipped: string[] = []
    if (!Object.hasOwn(accepted, name)) accepted[name] = isPlainRecord(value) ? copyRecord(value) : value
    else if (isPlainRecord(current) && isPlainRecord(value)) addMissing(current, value, `agents.${written}`, skipped)
    else if (!equalValues(current, value)) skipped.push(`agents.${written}`)
    refused.push(...skipped.map((key) => `${key} (another spelling of ${name} sets it too)`))
  }
  return { accepted, refused }
}

/** Whether a setting is left anywhere inside, so that a file with nothing but empty blocks does not count as imported. */
export function holdsSettings(value: unknown): boolean {
  return isPlainRecord(value) ? Object.values(value).some(holdsSettings) : value !== undefined
}
