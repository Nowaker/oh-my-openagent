import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { availableParallelism, tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { BUILD_NODES } from "./build-nodes"

const BUILD = join(import.meta.dir, "build.ts")
const TIMEOUT_MS = 15_000
const probes: string[] = []

// Every process a step starts names its probe directory, so none can outlive a failed test.
afterEach(() => {
  for (const probe of probes.splice(0)) {
    // A process can fork while pkill lists, so repeat until nothing matches.
    while (Bun.spawnSync(["pkill", "-9", "-f", probe]).exitCode === 0) {}
    rmSync(probe, { recursive: true, force: true })
  }
})

/** The real build.ts over the real graph, with every step's command replaced by `step`. */
function stubBuild(step: string, keep: string | undefined) {
  const probe = mkdtempSync(join(tmpdir(), "omo-build-test-"))
  probes.push(probe)
  const script = (name: string, body: string) => {
    writeFileSync(join(probe, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(probe, name), 0o755)
  }
  for (const command of ["bun", "tsc"]) script(command, step)
  const { OMO_BUILD_PROFILE: _profile, OMO_BUILD_KEEP_PROCESS_GROUP: _keep, ...inherited } = process.env
  const start = (path = `${probe}${delimiter}${process.env.PATH ?? ""}`) =>
    Bun.spawn([process.execPath, BUILD], {
      env: {
        ...inherited,
        PATH: path,
        PROBE: probe,
        ...(keep === undefined ? {} : { OMO_BUILD_KEEP_PROCESS_GROUP: keep }),
      },
      stdio: ["ignore", "pipe", "ignore"],
      // The build leads its own group, so a step in any other group left it.
      detached: true,
      timeout: TIMEOUT_MS,
      killSignal: "SIGKILL",
    })
  return { probe, script, start }
}

/** A build whose `build:schema` step runs `slow`, which starts `held`, and whose `build:omo-schema` fails on demand. */
async function failBeside(
  slow: string,
  keep: string | undefined,
  prepare?: (stub: ReturnType<typeof stubBuild>) => void,
) {
  const stub = stubBuild(
    `case "$*" in
  "run build:schema") ${slow} ;;
  "run build:omo-schema") read -r _ < "$PROBE/fail"; exit 3 ;;
esac`,
    keep,
  )
  const { probe, script, start } = stub
  script("held", `exec 7> "$PROBE/alive"; echo started >&7; read -r _ < "$PROBE/never"`)
  prepare?.(stub)
  const fifos = ["alive", "fail", "never"].map((name) => join(probe, name))
  expect(Bun.spawnSync(["mkfifo", ...fifos]).exitCode).toBe(0)
  const reader = Bun.spawn(["cat", join(probe, "alive")], { stdout: "pipe", timeout: TIMEOUT_MS })
  const alive = reader.stdout.getReader()
  const build = start()
  expect(new TextDecoder().decode((await alive.read()).value)).toBe("started\n")
  const failing = ["sh", "-c", `echo now > "$1"`, "sh", join(probe, "fail")]
  expect(Bun.spawnSync(failing, { timeout: TIMEOUT_MS }).exitCode).toBe(0)
  const output = await new Response(build.stdout).text()
  await build.exited
  return { build, reader, output, lastLine: output.trimEnd().split("\n").at(-1) }
}

const FAILURE = "build: FAILED: build:omo-schema failed with exit code 3"

describe.skipIf(process.platform === "win32")("build.ts process groups", () => {
  test.each([
    { keep: undefined, inBuildGroup: false },
    { keep: "1", inBuildGroup: true },
  ])(
    "#given OMO_BUILD_KEEP_PROCESS_GROUP=$keep #when every step runs #then steps in the build's own group: $inBuildGroup",
    async ({ keep, inBuildGroup }) => {
      const { probe, start } = stubBuild(`ps -o pgid= -p $$ >> "$PROBE/groups"`, keep)
      const build = start()
      expect(await build.exited).toBe(0)
      const groups = readFileSync(join(probe, "groups"), "utf8").trim().split("\n").map(Number)
      expect(groups).toHaveLength(BUILD_NODES.length + 1)
      expect(groups.every((group) => (group === build.pid) === inBuildGroup)).toBe(true)
    },
  )

  test("#given a kept process group and no ps #when the build starts #then it fails before any step runs", async () => {
    const { probe, start } = stubBuild(`: > "$PROBE/ran"`, "1")
    const build = start(probe)
    expect(await build.exited).toBe(1)
    expect(existsSync(join(probe, "ran"))).toBe(false)
  })
})

// With one CPU the slow step takes the only slot and the failing one never starts.
describe.skipIf(process.platform === "win32" || availableParallelism() < 2)("build.ts failing step", () => {
  const slow = {
    "a child of a running step": `sh "$PROBE/held" & wait`,
    "an orphan of a running step": `(sh "$PROBE/held" &); read -r _ < "$PROBE/never"`,
    "a child of a finished step": `sh "$PROBE/held" & exit 0`,
  }
  const cases = Object.entries(slow).flatMap(([survivor, step]) =>
    [undefined, "1"].map((keep) => ({ survivor, step, keep })),
  )
  test.each(cases)(
    "#given OMO_BUILD_KEEP_PROCESS_GROUP=$keep and $survivor #when another step fails #then it is killed and the build reports the failure",
    async ({ step, keep }) => {
      const { build, reader, lastLine } = await failBeside(step, keep)
      expect([build.exitCode, lastLine]).toEqual([1, FAILURE])
      // End of file arrives only once nothing holds the FIFO any more.
      expect(await reader.exited).toBe(0)
    },
  )

  test("#given a kept process group and a ps that stops working #when a step fails #then the build says so, ends, and still reports the failure", async () => {
    const { build, output, lastLine } = await failBeside(slow["a child of a running step"], "1", ({ script }) => {
      script("ps", `[ -e "$PROBE/listed" ] && exit 1; : > "$PROBE/listed"; exec ${Bun.which("ps")} "$@"`)
    })
    expect([build.exitCode, lastLine]).toEqual([1, FAILURE])
    expect(output).toContain("could not list the steps' processes")
  })
})
