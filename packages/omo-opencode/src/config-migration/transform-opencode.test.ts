import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, posix } from "node:path"

import { OmoConfigSchema } from "@oh-my-opencode/omo-config-core"

import { OhMyOpenCodeConfigSchema } from "../config/schema/oh-my-opencode-config"
import { IMPORTABLE_OPENCODE_KEYS, transformOpenCodeSources } from "./transform-opencode"
import {
  CONFIG_JSONC_MIGRATION_ID,
  OPENCODE_CONFIG_MIGRATION_ID,
  discoverLegacyConfigGroups,
  transformConfigJsoncSources,
  type DiscoveredLegacyConfigSource,
  type LoadedLegacyConfigSource,
} from "./index"

function loaded(source: DiscoveredLegacyConfigSource, value: unknown): LoadedLegacyConfigSource {
  return { path: source.path, value }
}

describe("OpenCode config migration transform", () => {
  test("#given the importable key set #when compared to the current [opencode] view schema #then it matches the schema keys", () => {
    // given: the migration contract - a key imports iff the current view schema still accepts it
    const schemaKeys = Object.keys(OhMyOpenCodeConfigSchema.shape).filter(
      (key) => key !== "$schema" && key !== "_migrations",
    )

    // when
    const expected = [...new Set([...schemaKeys, "models"])]

    // then
    expect([...IMPORTABLE_OPENCODE_KEYS].sort()).toEqual([...expected].sort())
  })
  test("#given root and profile configs, config.jsonc, and a project config #when transformed #then the golden unified documents parse through OmoConfigSchema", () => {
    // given
    const fixtureRoot = mkdtempSync(join(tmpdir(), "omo-config-transform-"))
    const homeDir = join(fixtureRoot, "home")
    const projectDir = join(fixtureRoot, "project")
    const rootConfigPath = join(homeDir, ".config", "opencode", "oh-my-openagent.jsonc")
    const focusedProfilePath = join(homeDir, ".config", "opencode", "profiles", "focused", "oh-my-openagent.jsonc")
    const kimiProfilePath = join(homeDir, ".config", "opencode", "profiles", "kimi", "oh-my-opencode.json")
    const configJsoncPath = join(homeDir, ".omo", "config.jsonc")
    const projectConfigPath = join(projectDir, ".opencode", "oh-my-openagent.jsonc")
    const fixturePaths = [rootConfigPath, focusedProfilePath, kimiProfilePath, configJsoncPath, projectConfigPath]
    for (const path of fixturePaths) mkdirSync(join(path, ".."), { recursive: true })
    writeFileSync(rootConfigPath, "{}")
    writeFileSync(focusedProfilePath, "{}")
    writeFileSync(kimiProfilePath, "{}")
    writeFileSync(configJsoncPath, "{}")
    writeFileSync(projectConfigPath, "{}")

    try {
      const groups = discoverLegacyConfigGroups({
        cwd: projectDir,
        environment: { HOME: homeDir, XDG_CONFIG_HOME: join(homeDir, ".config") },
        homeDir,
        pathOperations: posix,
        platform: "linux",
      })
      const opencodeGroup = groups.find((group) => group.id === OPENCODE_CONFIG_MIGRATION_ID)
      const configJsoncGroup = groups.find((group) => group.id === CONFIG_JSONC_MIGRATION_ID)
      if (opencodeGroup === undefined || configJsoncGroup === undefined)
        throw new Error("Expected both migration groups")
      const root = opencodeGroup.sources.find((source) => source.kind === "user-config")
      const focused = opencodeGroup.sources.find((source) => source.profile === "focused")
      const kimi = opencodeGroup.sources.find((source) => source.profile === "kimi")
      const project = opencodeGroup.sources.find((source) => source.kind === "project-config")
      const configJsonc = configJsoncGroup.sources.find((source) => source.kind === "config-jsonc")
      if (
        root === undefined ||
        focused === undefined ||
        kimi === undefined ||
        project === undefined ||
        project.projectRoot === undefined ||
        configJsonc === undefined
      ) {
        throw new Error("Expected fixture sources")
      }
      const opencode = transformOpenCodeSources({
        discovered: opencodeGroup.sources,
        scope: { kind: "user" },
        sources: [
          loaded(root, {
            $schema: "https://legacy.example/schema.json",
            agents: { oracle: { model: "old-model" } },
            categories: { deep: { model: "old-model" } },
          }),
          loaded(focused, {
            agents: { oracle: { model: "old-model" } },
            categories: { deep: { model: "focused-model" } },
          }),
          loaded(kimi, { agents: { oracle: { model: "kimi-model" } } }),
          loaded(project, { agents: { oracle: { model: "project-model" } } }),
        ],
      })
      const configJsoncDocument = transformConfigJsoncSources({
        discovered: configJsoncGroup.sources,
        sources: [
          loaded(configJsonc, {
            $schema: "https://legacy.example/config.schema.json",
            "[opencode]": { background_task: { enabled: true } },
            "[codex]": { telemetry: { enabled: false } },
            "[omo]": { agents: { oracle: { model: "senpi-model" } } },
          }),
        ],
      })
      const projectDocument = transformOpenCodeSources({
        discovered: opencodeGroup.sources,
        scope: { kind: "project", projectRoot: project.projectRoot },
        sources: [loaded(project, { agents: { oracle: { model: "project-model" } } })],
      })

      // when
      const userDocument = {
        ...configJsoncDocument.document,
        ...opencode.document,
        "[opencode]": {
          ...configJsoncDocument.document["[opencode]"],
          ...opencode.document["[opencode]"],
        },
      }
      const userResult = OmoConfigSchema.safeParse(userDocument)
      const projectResult = OmoConfigSchema.safeParse(projectDocument.document)

      // then
      expect(userResult.success).toBe(true)
      expect(projectResult.success).toBe(true)
      expect(userDocument).toEqual({
        $schema: "https://raw.githubusercontent.com/code-yeongyu/oh-my-openagent/dev/assets/omo.schema.json",
        "[opencode]": {
          agents: { oracle: { model: "old-model" } },
          background_task: { enabled: true },
          categories: { deep: { model: "old-model" } },
        },
        "[codex]": { telemetry: { enabled: false } },
        "[native]": { agents: { oracle: { model: "senpi-model" } } },
        profiles: {
          focused: { "[opencode]": { categories: { deep: { model: "focused-model" } } } },
          kimi: { "[opencode]": { agents: { oracle: { model: "kimi-model" } } } },
        },
      })
      expect(projectDocument.document["[opencode]"]).toEqual({ agents: { oracle: { model: "project-model" } } })
    } finally {
      rmSync(fixtureRoot, { force: true, recursive: true })
    }
  })

  test("#given an identical profile subtree and a sidecar recording a reverted migration #when transformed #then the profile holds only what differs and models stay as written", () => {
    // given
    const root: DiscoveredLegacyConfigSource = {
      baseRoot: "/home/alice/.config/opencode",
      configPath: "/home/alice/.config/opencode/oh-my-openagent.jsonc",
      kind: "user-config",
      path: "/home/alice/.config/opencode/oh-my-openagent.jsonc",
      precedence: 0,
    }
    const profile: DiscoveredLegacyConfigSource = {
      baseRoot: root.baseRoot,
      configPath: "/home/alice/.config/opencode/profiles/kimi/oh-my-openagent.jsonc",
      kind: "profile-config",
      path: "/home/alice/.config/opencode/profiles/kimi/oh-my-openagent.jsonc",
      precedence: 0,
      profile: "kimi",
    }
    const sidecar: DiscoveredLegacyConfigSource = {
      ...root,
      kind: "migration-sidecar",
      path: `${root.path}.migrations.json`,
    }

    // when
    const result = transformOpenCodeSources({
      discovered: [root, profile, sidecar],
      scope: { kind: "user" },
      sources: [
        loaded(root, { agents: { oracle: { model: "reverted-old-model" }, atlas: { model: "same" } } }),
        loaded(profile, { agents: { oracle: { model: "reverted-old-model" }, atlas: { model: "different" } } }),
        loaded(sidecar, { appliedMigrations: ["model-version:reverted-old-model->new-model"] }),
      ],
    })

    // then
    expect(result.document["[opencode]"]).toEqual({
      agents: { atlas: { model: "same" }, oracle: { model: "reverted-old-model" } },
    })
    expect(result.document.profiles).toEqual({
      kimi: { "[opencode]": { agents: { atlas: { model: "different" } } } },
    })
    expect(result.document.legacy_migrations).toEqual({
      [root.path]: ["model-version:reverted-old-model->new-model"],
    })
  })

  test("#given legacy config keys #when transforming #then keys with current equivalents are imported and the rest are reported", () => {
    const root: DiscoveredLegacyConfigSource = {
      baseRoot: "/home/alice/.config/opencode",
      configPath: "/home/alice/.config/opencode/oh-my-openagent.jsonc",
      kind: "user-config",
      path: "/home/alice/.config/opencode/oh-my-openagent.jsonc",
      precedence: 0,
    }

    const result = transformOpenCodeSources({
      discovered: [root],
      scope: { kind: "user" },
      sources: [
        loaded(root, {
          agents: {
            OmO: { model: "anthropic/claude-opus-4-4" },
            oracle: { model: "anthropic/claude-opus-4-4" },
          },
          categories: { deep: { model: "anthropic/claude-opus-4-4" } },
          disabled_agents: ["OmO"],
          disabled_hooks: ["anthropic-auto-compact", "empty-message-sanitizer"],
          experimental: { hashline_edit: { enabled: true } },
          lsp: { typescript: { command: ["typescript-language-server", "--stdio"] } },
          omo_agent: { model: "provider/sisyphus" },
        }),
      ],
    })

    expect(result.document["[opencode]"]).toEqual({
      agents: {
        oracle: { model: "anthropic/claude-opus-4-4" },
        sisyphus: { model: "anthropic/claude-opus-4-4" },
      },
      categories: { deep: { model: "anthropic/claude-opus-4-4" } },
      disabled_agents: ["OmO"],
      disabled_hooks: ["anthropic-auto-compact", "empty-message-sanitizer"],
      sisyphus_agent: { model: "provider/sisyphus" },
    })
    expect(result.diagnostics).toEqual([
      "not imported: experimental.hashline_edit (invalid value)",
      "not imported: lsp",
    ])
    expect(result.document.legacy_migrations).toBeUndefined()
  })

  test("#given disabled_hooks and git_master alongside unmapped keys #when transforming #then they migrate into [opencode] and only the unmapped keys are reported", () => {
    const root: DiscoveredLegacyConfigSource = {
      baseRoot: "/home/alice/.config/opencode",
      configPath: "/home/alice/.config/opencode/oh-my-opencode.json",
      kind: "user-config",
      path: "/home/alice/.config/opencode/oh-my-opencode.json",
      precedence: 0,
    }

    const result = transformOpenCodeSources({
      discovered: [root],
      scope: { kind: "user" },
      sources: [
        loaded(root, {
          lsp: { typescript: { command: ["typescript-language-server", "--stdio"] } },
          made_up_key: "a value",
          disabled_hooks: ["comment-checker"],
          git_master: { commit_footer: true, include_co_authored_by: false },
        }),
      ],
    })
    const parsed = OmoConfigSchema.safeParse(result.document)

    expect(parsed.success).toBe(true)
    expect(result.document["[opencode]"]).toEqual({
      disabled_hooks: ["comment-checker"],
      git_master: { commit_footer: true, include_co_authored_by: false },
    })
    expect(result.diagnostics).toEqual(["not imported: lsp", "not imported: made_up_key"])
    expect(result.sourcesLeftInPlace).toBeUndefined()
    for (const diagnostic of result.diagnostics) expect(diagnostic).toMatch(/^not imported: [a-z_]+$/)
  })

  test("#given legacy files that hold nothing the current config takes #when transformed #then they and their sidecars stay, named, and an empty file does not", () => {
    const root: DiscoveredLegacyConfigSource = {
      baseRoot: "/home/alice/.config/opencode",
      configPath: "/home/alice/.config/opencode/oh-my-openagent.jsonc",
      kind: "user-config",
      path: "/home/alice/.config/opencode/oh-my-openagent.jsonc",
      precedence: 0,
    }
    const sidecar: DiscoveredLegacyConfigSource = {
      ...root,
      kind: "migration-sidecar",
      path: `${root.path}.migrations.json`,
    }
    const cases: ReadonlyArray<{ readonly value: unknown; readonly notImported: readonly string[]; readonly stays: boolean }> = [
      { value: {}, notImported: [], stays: false },
      { value: { $schema: "https://legacy.example/schema.json" }, notImported: [], stays: false },
      {
        value: { agents: "not-a-record", categories: null },
        notImported: ["agents (invalid value)", "categories (invalid value)"],
        stays: true,
      },
      { value: { auto_update: "false" }, notImported: ["auto_update (invalid value)"], stays: true },
      { value: { agents: {}, made_up_key: 1 }, notImported: ["made_up_key"], stays: true },
      { value: { lsp: {}, made_up_key: 1 }, notImported: ["lsp", "made_up_key"], stays: true },
      { value: ["not a config"], notImported: [], stays: true },
    ]

    for (const { value, notImported, stays } of cases) {
      const result = transformOpenCodeSources({
        discovered: [root, sidecar],
        scope: { kind: "user" },
        sources: [loaded(root, value), loaded(sidecar, { appliedMigrations: [] })],
      })

      expect(OmoConfigSchema.safeParse(result.document).success).toBe(true)
      expect(result.document["[opencode]"]).toBeUndefined()
      expect(result.sourcesLeftInPlace).toEqual(
        stays
          ? [
              { path: root.path, imported: false },
              { path: sidecar.path, imported: false },
            ]
          : undefined,
      )
      expect(result.diagnostics).toEqual([
        ...notImported.map((key) => `not imported: ${key}`),
        ...(stays ? [`left in place, no longer read: ${root.path}`] : []),
      ])
    }
  })

  function userTransform(value: unknown) {
    const root: DiscoveredLegacyConfigSource = {
      baseRoot: "/home/alice/.config/opencode",
      configPath: "/home/alice/.config/opencode/oh-my-openagent.jsonc",
      kind: "user-config",
      path: "/home/alice/.config/opencode/oh-my-openagent.jsonc",
      precedence: 0,
    }
    return transformOpenCodeSources({ discovered: [root], scope: { kind: "user" }, sources: [loaded(root, value)] })
  }

  test("#given valid and invalid values in one file #when transformed #then the valid ones are imported and the others are named without their value", () => {
    const result = userTransform({
      agents: { oracle: { model: "anthropic/legacy", temperature: "hot" } },
      auto_update: "false",
      monitor: { enabled: true },
    })

    expect(result.document["[opencode]"]).toEqual({
      agents: { oracle: { model: "anthropic/legacy" } },
      monitor: { enabled: true },
    })
    expect(result.diagnostics).toEqual([
      "not imported: agents.oracle.temperature (invalid value)",
      "not imported: auto_update (invalid value)",
    ])
    expect(result.sourcesLeftInPlace).toBeUndefined()
  })

  test("#given two spellings of an agent, the current one with an invalid value #when transformed #then the valid value is kept", () => {
    const result = userTransform({
      agents: { sisyphus: { model: 42 }, Sisyphus: { model: "provider/model" } },
    })

    expect(result.document["[opencode]"]).toEqual({ agents: { sisyphus: { model: "provider/model" } } })
    expect(result.diagnostics).toEqual(["not imported: agents.sisyphus.model (invalid value)"])
  })

  test("#given an agent under two spellings #when transformed #then they are joined, the current spelling wins, and what it overrides is named", () => {
    const result = userTransform({
      agents: {
        sisyphus: { model: "anthropic/current", temperature: 0.1 },
        Sisyphus: { model: "anthropic/older", temperature: 0.1, prompt_append: "Be brief." },
      },
    })

    expect(result.document["[opencode]"]).toEqual({
      agents: { sisyphus: { model: "anthropic/current", temperature: 0.1, prompt_append: "Be brief." } },
    })
    expect(result.diagnostics).toEqual([
      "not imported: agents.Sisyphus.model (another spelling of sisyphus sets it too)",
    ])
  })
})
