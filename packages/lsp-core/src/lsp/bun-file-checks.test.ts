import { afterEach, describe, expect, it } from "bun:test"
import { join } from "node:path"

import { createStandaloneMcpRequestContext, runWithRequestContext } from "../request-context.js"
import { executeLspDiagnostics } from "../tools/diagnostics.js"
import type { LspDiagnosticsDetails } from "../tools/types.js"
import {
  type BunFileCheckTarget,
  BunFileChecks,
  bunFileCheckTarget,
  CHECK_COMMAND_PREFIX_ENV,
  FILE_CHECK_CALL_TIMEOUT_MS,
  FILE_CHECK_RUN_TIMEOUT_MS,
} from "./bun-file-checks.js"
import { __resetBunCommandProbeCacheForTests, type BunCommandRun } from "./bun-project-checks.js"
import { ControlledClock } from "./controlled-clock-test-support.js"
import { createFakeBun, createProject, removeFakeBunFixtures } from "./fake-bun-test-support.js"
import type { MemoryCheck } from "./memory-check.js"

const prefix = process.env[CHECK_COMMAND_PREFIX_ENV]
afterEach(() => {
  __resetBunCommandProbeCacheForTests()
  removeFakeBunFixtures()
  if (prefix === undefined) delete process.env[CHECK_COMMAND_PREFIX_ENV]
  else process.env[CHECK_COMMAND_PREFIX_ENV] = prefix
})

const target = (file: string, root = "/p"): BunFileCheckTarget => ({
  bunPath: "/bin/bun",
  root,
  filePath: `${root}/${file}`,
})
const typeError = (file: string) => `${file}(1,14): error TS2322: Type 'string' is not assignable to type 'number'.`

/** What the real `bun check` printed for files like these (bun 1.4.5), told by their names. */
function bunCheck(files: readonly string[]): BunCommandRun {
  const named = (name: string) => files.filter((file) => file.includes(name))
  const report = (exitCode: number, lines: readonly string[], stderr: string) => ({
    exitCode,
    stdout: lines.map((line) => `${line}\n`).join(""),
    stderr,
  })
  const syntax = [...named("syntax"), ...(named("imports-broken").length > 0 ? ["/p/broken.ts"] : [])]
  if (syntax.length > 0) {
    return report(
      1,
      syntax.map((file) => `${file}(1,19): error TS1109: Expression expected.`),
      `note: Stopped before type checking ${files.length} files. Fix the errors above to see the rest.\nFound 1 error in 1 file, checked 0 files [1ms]\n`,
    )
  }
  const missing = named("missing").map((file) => `error TS6053: File '${file}' not found.`)
  const errors = [
    ...missing,
    ...named("wrong").map(typeError),
    ...(named("imports-bad").length > 0 ? [typeError("/p/other.ts")] : []),
  ]
  const checked = files.length - missing.length - named("ignored").length
  return errors.length > 0
    ? report(1, errors, `Found ${errors.length} errors in 1 file, checked ${checked} files [1ms]\n`)
    : report(0, [], `✓ No type errors in ${checked} files [1ms]\n`)
}

/** Checks whose runs end only when the test says so. */
function heldChecks(memoryCheck?: MemoryCheck) {
  const clock = new ControlledClock()
  const runs: {
    readonly files: readonly string[]
    readonly args: readonly string[]
    readonly finish: () => void
    killed: boolean
  }[] = []
  const waiters: { readonly count: number; readonly resolve: () => void }[] = []
  const checks = new BunFileChecks({
    timers: clock,
    ...(memoryCheck === undefined ? {} : { memoryCheck }),
    run: (_bun, args, _cwd, signal) =>
      new Promise((resolve, reject) => {
        const files = args.filter((arg) => arg.endsWith(".ts"))
        const run = { files, args, finish: () => resolve(bunCheck(files)), killed: false }
        signal?.addEventListener("abort", () => {
          run.killed = true
          reject(signal.reason)
        })
        runs.push(run)
        for (const waiter of waiters) if (runs.length >= waiter.count) waiter.resolve()
      }),
  })
  const started = (count: number) =>
    new Promise<void>((resolve) => (runs.length >= count ? resolve() : waiters.push({ count, resolve })))
  return { checks, clock, runs, started }
}

/** The answer for `file` when it is checked together with `others`, after a run that held them up. */
async function checkedTogether(file: string, others: readonly string[] = []) {
  const { checks, runs, started } = heldChecks()
  const first = checks.check(target("first.ts"))
  await started(1)
  const [answer] = [file, ...others].map((name) => checks.check(target(name)))
  let finished = 0
  const finishAll = async () => {
    for (;;) {
      await started(finished + 1)
      runs[finished]?.finish()
      finished += 1
    }
  }
  void finishAll()
  await first
  return { answer: await answer, runs: runs.map(({ files }) => files.map((path) => path.slice("/p/".length))) }
}

describe("BunFileChecks", () => {
  it("#given a run in progress #when more files are asked for #then they share the next run, one project at a time", async () => {
    const { checks, runs, started } = heldChecks()
    const first = checks.check(target("first.ts"))
    await started(1)
    const rest = [
      checks.check(target("wrong.ts")),
      checks.check(target("a.ts", "/q")),
      checks.check(target("b.ts")),
      checks.check(target("b.ts")),
    ]
    expect(runs).toHaveLength(1)

    runs[0]?.finish()
    expect(await first).toEqual({ items: [] })
    await started(2)
    expect(runs[1]?.files).toEqual(["/p/wrong.ts", "/p/b.ts"])
    expect(runs).toHaveLength(2)
    runs[1]?.finish()
    await started(3)
    expect(runs[2]?.files).toEqual(["/q/a.ts"])
    runs[2]?.finish()

    const [wrong, ...clean] = await Promise.all(rest)
    expect(wrong?.items.map(({ code }) => code)).toEqual(["TS2322"])
    expect(clean).toEqual([{ items: [] }, { items: [] }, { items: [] }])
  })

  it.each(["syntax.ts", "imports-broken.ts", "missing.ts", "ignored.ts"])(
    "#given %s in the same run #when it keeps a wrong or a clean file from being checked #then those are checked again",
    async (spoiler) => {
      expect((await checkedTogether("wrong.ts", [spoiler])).answer?.items).toHaveLength(1)
      expect((await checkedTogether("clean.ts", [spoiler])).answer).toEqual({ items: [] })
    },
  )

  it("#given files stopped by a syntax error in one of them #when they run again #then the others stay together", async () => {
    const { answer, runs } = await checkedTogether("clean.ts", ["syntax.ts", "wrong.ts"])
    expect(answer).toEqual({ items: [] })
    expect(runs).toEqual([["first.ts"], ["clean.ts", "syntax.ts", "wrong.ts"], ["clean.ts", "wrong.ts"]])
  })

  it("#given a file whose types cannot be checked #when asked for #then the answer says why and is not a clean one", async () => {
    const reason = async (file: string) => (await checkedTogether(file)).answer
    expect((await reason("imports-broken.ts"))?.notChecked).toBe(
      "bun check could not check it because of /p/broken.ts: error[bun check] (TS1109) at 1:18: Expression expected.",
    )
    expect((await reason("missing.ts"))?.notChecked).toContain("TS6053: File '/p/missing.ts' not found.")
    expect((await reason("ignored.ts"))?.notChecked).toContain("did not check it (exit 0): ✓ No type errors in 0 files")
    const broken = await reason("syntax.ts")
    expect(broken?.items).toHaveLength(1)
    expect(broken?.notChecked).toContain("once the syntax errors are fixed")
  })

  it("#given an error in an imported file only #when asked for #then the file itself is clean", async () => {
    expect((await checkedTogether("imports-bad.ts")).answer).toEqual({ items: [] })
  })

  it("#given a declaration file #when asked for #then it runs apart, with skipLibCheck off", async () => {
    const { checks, runs, started } = heldChecks()
    const answers = [checks.check(target("a.ts")), checks.check(target("types.d.ts"))]
    await started(1)
    expect(runs[0]?.args).toEqual(["check", "--no-pretty", "/p/a.ts"])
    runs[0]?.finish()
    await started(2)
    expect(runs[1]?.args).toEqual(["check", "--no-pretty", "--skipLibCheck=false", "/p/types.d.ts"])
    runs[1]?.finish()
    await Promise.all(answers)
  })

  it("#given a run that takes too long #when its time is over #then it is ended, its callers are told what to run, and the next run starts", async () => {
    process.env[CHECK_COMMAND_PREFIX_ENV] = "queue --"
    const { checks, clock, runs, started } = heldChecks()
    const slow = checks.check(target("it's slow.ts"))
    await started(1)
    const next = checks.check(target("next.ts"))
    clock.advanceBy(FILE_CHECK_RUN_TIMEOUT_MS)

    expect(await slow).toEqual({
      items: [],
      notChecked:
        "bun check did not finish within 12s. Run `queue -- bun check --no-script '/p/it'\\''s slow.ts'` instead.",
    })
    expect(runs[0]?.killed).toBe(true)
    await started(2)
    runs[1]?.finish()
    expect(await next).toEqual({ items: [] })
  })

  it("#given a caller that waits for others #when its own time is over #then it gets an answer and never runs", async () => {
    const { checks, clock, runs, started } = heldChecks()
    const first = checks.check(target("first.ts"))
    await started(1)
    const waiting = checks.check(target("a.ts", "/q"))
    const third = checks.check(target("b.ts", "/r"))
    clock.advanceBy(FILE_CHECK_RUN_TIMEOUT_MS)
    await first
    await started(2)
    clock.advanceBy(FILE_CHECK_CALL_TIMEOUT_MS - FILE_CHECK_RUN_TIMEOUT_MS)

    expect((await waiting).notChecked).toStartWith("no answer from bun check within 20s. Run `")
    expect((await third).notChecked).toStartWith("no answer from bun check within 20s. Run `")
    expect(runs.map(({ killed }) => killed)).toEqual([true, true])
  })

  it("#given two callers of one run #when both cancel #then the run ends with the second", async () => {
    const { checks, runs, started } = heldChecks()
    const first = checks.check(target("first.ts"))
    await started(1)
    const callers = [new AbortController(), new AbortController()]
    const answers = callers.map(({ signal }, index) =>
      checks.check(target(`${index}.ts`), signal).catch((error: unknown) => error),
    )
    runs[0]?.finish()
    await first
    await started(2)

    callers[0]?.abort(new Error("first left"))
    expect(await answers[0]).toEqual(new Error("first left"))
    expect(runs[1]?.killed).toBe(false)
    callers[1]?.abort(new Error("second left"))
    expect(await answers[1]).toEqual(new Error("second left"))
    expect(runs[1]?.killed).toBe(true)
  })

  it("#given a memory check that refuses #when asked for #then nothing runs and the answer has the reason", async () => {
    delete process.env[CHECK_COMMAND_PREFIX_ENV]
    const asked: (readonly string[])[] = []
    const { checks, runs } = heldChecks(async (root, command) => {
      asked.push([root, ...command])
      return "1.1 GB free."
    })

    expect(await checks.check(target("a.ts"))).toEqual({
      items: [],
      notChecked: "1.1 GB free. Run `bun check --no-script /p/a.ts` instead.",
    })
    expect(asked).toEqual([["/p", "/bin/bun", "check", "--no-pretty", "/p/a.ts"]])
    expect(runs).toEqual([])
  })
})

describe("lsp_diagnostics on one file of a Bun project", () => {
  it("#given a type error #when diagnosed #then bun check answers and no language server is asked for", async () => {
    const root = createProject({ "bun.lock": "", "src/x.ts": "", "src/clean.ts": "" })
    const bun = createFakeBun({
      commands: ["check"],
      checkStdout: `${typeError("src/x.ts")}\n`,
      checkStderr: "Found 1 error in 1 file, checked 2 files [1ms]\n",
      checkExitCode: 1,
    })
    const fileChecks = new BunFileChecks()
    const diagnose = (file: string) =>
      runWithRequestContext(createStandaloneMcpRequestContext({ cwd: root }), () =>
        executeLspDiagnostics({ filePath: file }, undefined, { resolveBun: () => bun.path, fileChecks }),
      )

    const wrong = await diagnose("src/x.ts")
    expect(wrong.content[0]?.text).toBe(
      "error[bun check] (TS2322) at 1:13: Type 'string' is not assignable to type 'number'.",
    )
    expect((wrong.details as LspDiagnosticsDetails).projectCommands).toEqual(["bun check"])
    expect((await diagnose("src/clean.ts")).content[0]?.text).toBe("No diagnostics found")
    expect((await diagnose("src/nothere.ts")).content[0]?.text).toStartWith("Not confirmed clean: there is no file ")
  })

  it("#given another kind of file, project or bun #when looked at #then bun check is not for it", async () => {
    const files = { "package.json": "{}", "src/x.ts": "", "src/x.js": "" }
    const isFor = async (root: string, file: string, commands: readonly "check"[]) =>
      (await bunFileCheckTarget(join(root, file), { resolveBun: () => createFakeBun({ commands }).path })) !== undefined
    const bunProject = createProject({ ...files, "bun.lock": "" })

    expect(await isFor(bunProject, "src/x.ts", ["check"])).toBe(true)
    expect(await isFor(bunProject, "src/x.js", ["check"])).toBe(false)
    expect(await isFor(bunProject, "src/x.ts", [])).toBe(false)
    expect(await isFor(createProject(files), "src/x.ts", ["check"])).toBe(false)
  })
})
