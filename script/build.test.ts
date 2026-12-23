import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { BUILD_NODES } from "./build-nodes"

const BUILD = join(import.meta.dir, "build.ts")
const TIMEOUT_MS = 20_000
const scratches: string[] = []

afterEach(() => {
  for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** The real build.ts over the real graph, with every step's command replaced by `step`. */
function startBuild(step: string, env: Record<string, string>) {
  const probe = mkdtempSync(join(tmpdir(), "omo-build-test-"))
  scratches.push(probe)
  for (const command of ["bun", "tsc"]) {
    writeFileSync(join(probe, command), `#!/bin/sh\n${step}\n`)
    chmodSync(join(probe, command), 0o755)
  }
  const { OMO_BUILD_PROFILE: _profile, OMO_BUILD_KEEP_PROCESS_GROUP: _keep, ...inherited } = process.env
  const start = () =>
    Bun.spawn([process.execPath, BUILD], {
      env: { ...inherited, PATH: `${probe}${delimiter}${process.env.PATH ?? ""}`, PROBE: probe, ...env },
      stdio: ["ignore", "pipe", "inherit"],
      // The build leads its own group, so a step in any other group left it.
      detached: true,
      timeout: TIMEOUT_MS,
      killSignal: "SIGKILL",
    })
  return { probe, start }
}

describe.skipIf(process.platform === "win32")("build.ts process groups", () => {
  test.each([
    { keep: undefined, inBuildGroup: false },
    { keep: "1", inBuildGroup: true },
  ])(
    "#given OMO_BUILD_KEEP_PROCESS_GROUP=$keep #when every step runs #then steps in the build's own group: $inBuildGroup",
    async ({ keep, inBuildGroup }) => {
      const { probe, start } = startBuild(
        `ps -o pgid= -p $$ >> "$PROBE/groups"`,
        keep === undefined ? {} : { OMO_BUILD_KEEP_PROCESS_GROUP: keep },
      )
      const build = start()
      expect(await build.exited).toBe(0)
      const groups = readFileSync(join(probe, "groups"), "utf8").trim().split("\n").map(Number)
      expect(groups).toHaveLength(BUILD_NODES.length + 1)
      expect(groups.every((group) => (group === build.pid) === inBuildGroup)).toBe(true)
    },
    TIMEOUT_MS,
  )

  test.each([{ keep: undefined }, { keep: "1" }])(
    "#given OMO_BUILD_KEEP_PROCESS_GROUP=$keep and a slow step with a child of its own #when another step fails #then both are killed and the build reports the failure",
    async ({ keep }) => {
      const { probe, start } = startBuild(
        `case "$*" in
  "run build:schema") exec 7> "$PROBE/alive"; sleep 600 & echo started >&7; wait ;;
  "run build:omo-schema") read -r _ < "$PROBE/fail"; exit 3 ;;
esac`,
        keep === undefined ? {} : { OMO_BUILD_KEEP_PROCESS_GROUP: keep },
      )
      expect(Bun.spawnSync(["mkfifo", join(probe, "alive"), join(probe, "fail")]).exitCode).toBe(0)
      const reader = Bun.spawn(["cat", join(probe, "alive")], { stdout: "pipe", timeout: TIMEOUT_MS })
      const alive = reader.stdout.getReader()
      const build = start()
      expect(new TextDecoder().decode((await alive.read()).value)).toBe("started\n")
      expect(
        Bun.spawnSync(["sh", "-c", `echo now > "$1"`, "sh", join(probe, "fail")], { timeout: TIMEOUT_MS }).exitCode,
      ).toBe(0)

      const output = await new Response(build.stdout).text()
      expect([await build.exited, build.signalCode]).toEqual([1, null])
      expect(output.trimEnd().split("\n").at(-1)).toBe("build: FAILED: build:omo-schema failed with exit code 3")
      // End of file arrives only once the slow step and its child are both gone.
      expect(await reader.exited).toBe(0)
    },
    TIMEOUT_MS,
  )
})
