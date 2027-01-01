import { afterEach, describe, expect, it } from "bun:test"
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { createStandaloneMcpRequestContext, runWithRequestContext } from "../request-context.js"
import { executeLspDiagnostics } from "../tools/diagnostics.js"
import type { LspDiagnosticsDetails } from "../tools/types.js"
import {
  BunFileChecks,
  type BunFileChecksOptions,
  CHECK_COMMAND_PREFIX_ENV,
  FILE_CHECK_CALL_TIMEOUT_MS,
  FILE_CHECK_RUN_TIMEOUT_MS,
} from "./bun-file-checks.js"
import { __resetBunCommandProbeCacheForTests, type BunCommandRun } from "./bun-project-checks.js"
import { ControlledClock } from "./controlled-clock-test-support.js"
import { createFakeBun, createProject, removeFakeBunFixtures } from "./fake-bun-test-support.js"

const prefix = process.env[CHECK_COMMAND_PREFIX_ENV]
afterEach(() => {
  __resetBunCommandProbeCacheForTests()
  removeFakeBunFixtures()
  if (prefix === undefined) delete process.env[CHECK_COMMAND_PREFIX_ENV]
  else process.env[CHECK_COMMAND_PREFIX_ENV] = prefix
})

const typeError = (file: string) => `${file}(1,14): error TS2322: Type 'string' is not assignable to type 'number'.`
const answer = (exitCode: number, lines: readonly string[], stderr: string): BunCommandRun => ({
  exitCode,
  stdout: lines.map((line) => `${line}\n`).join(""),
  stderr,
})

/** What the real `bun check` prints for files like these (bun 1.4.5), told by their names. */
function bunCheck(args: readonly string[], cwd: string): BunCommandRun {
  const files = args.filter((arg) => arg.endsWith(".ts"))
  const named = (name: string) => files.filter((file) => file.includes(name))
  const alone = args.includes("--noResolve")
  const syntax = [...named("syntax"), ...(!alone && named("imports-broken").length > 0 ? [`${cwd}/broken.ts`] : [])]
  if (syntax.length > 0) {
    return answer(
      1,
      syntax.map((file) => `${file}(1,19): error TS1109: Expression expected.`),
      `note: Stopped before type checking ${files.length} files. Fix the errors above to see the rest.\nFound ${syntax.length} errors in ${syntax.length} files, checked 0 files [1ms]\n`,
    )
  }
  const errors = [
    ...named("wrong").map(typeError),
    ...(!alone && named("imports-bad").length > 0 ? [typeError(`${cwd}/other.ts`)] : []),
  ]
  const checked = files.length - named("ignored").length + (alone ? 0 : 3)
  return errors.length > 0
    ? answer(1, errors, `Found ${errors.length} errors in 1 file, checked ${checked} files [1ms]\n`)
    : answer(0, [], `✓ No type errors in ${checked} files [1ms]\n`)
}

const NAMES = ["first", "a", "b", "wrong", "clean", "next", "syntax", "imports-broken", "imports-bad", "ignored"]
const project = () => createProject({ "bun.lock": "", ...Object.fromEntries(NAMES.map((name) => [`${name}.ts`, ""])) })
const BUN = { resolveBun: () => "/bin/bun" }

interface HeldRun {
  readonly args: readonly string[]
  readonly files: readonly string[]
  readonly finish: (run?: BunCommandRun) => void
  killed: boolean
}

/** Checks whose runs end only when the test says so. */
function heldChecks(options: BunFileChecksOptions = {}) {
  const clock = new ControlledClock()
  const runs: HeldRun[] = []
  const waiters: { readonly count: number; readonly resolve: (run: HeldRun) => void }[] = []
  const checks = new BunFileChecks({
    timers: clock,
    hasCheck: async () => true,
    run: (_bun, args, cwd, signal) =>
      new Promise((resolve, reject) => {
        const files = args.filter((arg) => arg.endsWith(".ts")).map((file) => file.slice(cwd.length + 1))
        const run: HeldRun = { args, files, finish: (result = bunCheck(args, cwd)) => resolve(result), killed: false }
        signal?.addEventListener("abort", () => {
          run.killed = true
          reject(signal.reason)
        })
        runs.push(run)
        for (const waiter of waiters) if (runs.length === waiter.count) waiter.resolve(run)
      }),
    ...options,
  })
  /** The `count`-th run, once it has started. */
  const started = (count: number) =>
    new Promise<HeldRun>((resolve) => {
      const run = runs[count - 1]
      if (run) resolve(run)
      else waiters.push({ count, resolve })
    })
  /** Ends every run from the `count`-th on as soon as it starts. */
  const finishFrom = async (count: number): Promise<never> => {
    for (let next = count; ; next += 1) (await started(next)).finish()
  }
  return { checks, clock, runs, started, finishFrom }
}

/** The answer for `file` when it is checked together with `others`, after a run that held them up. */
async function checkedTogether(file: string, others: readonly string[] = []) {
  const root = project()
  const { checks, runs, started, finishFrom } = heldChecks()
  const first = checks.check(join(root, "first.ts"), BUN)
  await started(1)
  const [result] = [file, ...others].map((name) => checks.check(join(root, name), BUN))
  void finishFrom(1)
  await first
  return { result: await result, runs: runs.map(({ files }) => files) }
}

describe("BunFileChecks", () => {
  it("#given a run in progress #when more files are asked for #then they share the next run, one project at a time", async () => {
    const [p, q] = [project(), project()]
    const { checks, runs, started, finishFrom } = heldChecks()
    const first = checks.check(join(p, "first.ts"), BUN)
    await started(1)
    const rest = [join(p, "wrong.ts"), join(q, "a.ts"), join(p, "b.ts"), join(p, "b.ts")].map((f) =>
      checks.check(f, BUN),
    )
    expect(runs).toHaveLength(1)

    void finishFrom(1)
    expect(await first).toEqual({ items: [] })
    const [wrong, ...clean] = await Promise.all(rest)
    expect(wrong?.items.map(({ code }) => code)).toEqual(["TS2322"])
    expect(clean).toEqual([{ items: [] }, { items: [] }, { items: [] }])
    // Before each run comes one that proves which of its files are checked.
    expect(runs.map(({ files }) => files)).toEqual([
      ["first.ts"],
      ["first.ts"],
      ["wrong.ts", "b.ts"],
      ["wrong.ts", "b.ts"],
      ["a.ts"],
      ["a.ts"],
    ])
  })

  it.each(["syntax.ts", "imports-broken.ts", "ignored.ts"])(
    "#given %s in the same run #when it keeps a wrong or a clean file from being checked #then those are checked again",
    async (spoiler) => {
      expect((await checkedTogether("wrong.ts", [spoiler])).result?.items).toHaveLength(1)
      expect((await checkedTogether("clean.ts", [spoiler])).result).toEqual({ items: [] })
    },
  )

  it("#given files stopped by a syntax error in one of them #when they run again #then the others stay together", async () => {
    const { result, runs } = await checkedTogether("clean.ts", ["syntax.ts", "wrong.ts"])
    expect(result).toEqual({ items: [] })
    expect(runs.slice(2)).toEqual([
      ["clean.ts", "syntax.ts", "wrong.ts"],
      ["clean.ts", "syntax.ts", "wrong.ts"],
      ["clean.ts", "wrong.ts"],
      ["clean.ts", "wrong.ts"],
    ])
  })

  it("#given a file whose types cannot be checked #when asked for #then the answer says why and is not a clean one", async () => {
    const reason = async (file: string) => (await checkedTogether(file)).result
    expect((await reason("imports-broken.ts"))?.notChecked).toMatch(
      /^bun check could not check it because of .*broken\.ts: error\[bun check\] \(TS1109\) at 1:18: Expression expected\.$/,
    )
    expect((await reason("missing.ts"))?.notChecked).toMatch(/^there is no file .*missing\.ts\.$/)
    // Its run counts three imports as checked, and not the file.
    expect((await reason("ignored.ts"))?.notChecked).toBe("nothing shows that bun check checked it.")
    const broken = await reason("syntax.ts")
    expect(broken?.items).toHaveLength(1)
    expect(broken?.notChecked).toContain("once the errors that stopped bun check are fixed")
  })

  it.each([
    ["an unknown line", answer(0, [], "✓ No type errors in 1 file [1ms]\nwarning: something new\n")],
    [
      "an unknown line on stdout",
      answer(1, ["error in clean.ts: new format"], "Found 1 error in 1 file, checked 1 file [1ms]\n"),
    ],
    ["no summary", answer(0, [], "")],
    ["exit 1 without an error", answer(1, [], "✓ No type errors in 1 file [1ms]\n")],
    ["exit 0 with an error", answer(0, [typeError("other.ts")], "Found 1 error in 1 file, checked 2 files [1ms]\n")],
    [
      "fewer errors than it counted",
      answer(1, [typeError("other.ts")], "Found 2 errors in 2 files, checked 2 files [1ms]\n"),
    ],
    ["an end by signal", { ...answer(0, [], "✓ No type errors in 1 file [1ms]\n"), exitCode: null }],
  ])("#given %s #when a clean file is checked #then it is not called clean", async (_name, run) => {
    const root = project()
    const { checks, started } = heldChecks()
    const result = checks.check(join(root, "clean.ts"), BUN)
    ;(await started(1)).finish()
    ;(await started(2)).finish(run)
    expect((await result)?.notChecked).toStartWith("bun check gave an answer that is not known: ")
  })

  it("#given an error in an imported file only #when asked for #then the file itself is clean", async () => {
    expect((await checkedTogether("imports-bad.ts")).result).toEqual({ items: [] })
  })

  it("#given a file edited during its run #when the run ends #then it is checked once more, and never called clean if that repeats", async () => {
    const root = project()
    const file = join(root, "a.ts")
    const { checks, runs, started } = heldChecks()
    const wrong = answer(1, [typeError(file)], "Found 1 error in 1 file, checked 1 file [1ms]\n")
    const edited = checks.check(file, BUN)
    ;(await started(1)).finish()
    const run = await started(2)
    writeFileSync(file, "const once = 1")
    run.finish(wrong)
    ;(await started(3)).finish()
    ;(await started(4)).finish()
    expect(await edited).toEqual({ items: [] })

    const twice = checks.check(file, BUN)
    const proof = await started(5)
    writeFileSync(file, "const twice = 1")
    proof.finish()
    ;(await started(6)).finish()
    ;(await started(7)).finish()
    const last = await started(8)
    rmSync(file)
    last.finish(wrong)
    expect((await twice)?.notChecked).toStartWith("it was edited during two checks. Run `")
    expect((await twice)?.items).toEqual([])
    expect(runs).toHaveLength(8)
  })

  it("#given a file that is checked at all #when its answer comes #then it is that of the last run, which follows its imports", async () => {
    const root = project()
    const file = join(root, "a.ts")
    const { checks, runs, started } = heldChecks()
    const result = checks.check(file, BUN)
    ;(await started(1)).finish()
    // What the file imports has changed since the first run.
    ;(await started(2)).finish(answer(1, [typeError(file)], "Found 1 error in 1 file, checked 4 files [1ms]\n"))
    expect((await result)?.items).toHaveLength(1)
    expect(runs.map(({ args }) => args.includes("--noResolve"))).toEqual([true, false])
  })

  it("#given a good proof run #when the last run checked fewer files than were named #then none is called clean", async () => {
    const root = project()
    const { checks, runs, started } = heldChecks()
    const result = checks.check(join(root, "a.ts"), BUN)
    ;(await started(1)).finish()
    ;(await started(2)).finish(answer(0, [], "✓ No type errors in 0 files [1ms]\n"))
    expect(await result).toEqual({ items: [], notChecked: "nothing shows that bun check checked it." })
    expect(runs).toHaveLength(2)
  })

  it("#given a run that takes too long #when its time is over #then it is ended, its callers are told what to run, and the next run starts", async () => {
    process.env[CHECK_COMMAND_PREFIX_ENV] = "queue --"
    const root = createProject({ "bun.lock": "", "it's slow.ts": "", "next.ts": "" })
    const { checks, clock, runs, started, finishFrom } = heldChecks()
    const slow = checks.check(join(root, "it's slow.ts"), BUN)
    await started(1)
    const next = checks.check(join(root, "next.ts"), BUN)
    clock.advanceBy(FILE_CHECK_RUN_TIMEOUT_MS)

    const command = `queue -- bun check --no-script '${root}/it'\\''s slow.ts'`
    expect(await slow).toEqual({
      items: [],
      notChecked: `bun check did not finish within 12s. Run \`${command}\` instead.`,
    })
    expect(runs[0]?.killed).toBe(true)
    void finishFrom(2)
    expect(await next).toEqual({ items: [] })
  })

  it("#given a caller that waits for others #when its own time is over #then it gets an answer and never runs", async () => {
    const [p, q, r] = [project(), project(), project()]
    const { checks, clock, runs, started } = heldChecks()
    const first = checks.check(join(p, "first.ts"), BUN)
    await started(1)
    const waiting = [checks.check(join(q, "a.ts"), BUN), checks.check(join(r, "b.ts"), BUN)]
    clock.advanceBy(FILE_CHECK_RUN_TIMEOUT_MS)
    await first
    await started(2)
    clock.advanceBy(FILE_CHECK_CALL_TIMEOUT_MS - FILE_CHECK_RUN_TIMEOUT_MS)

    for (const result of await Promise.all(waiting)) {
      expect(result?.notChecked).toStartWith("no answer from bun check within 20s. Run `")
    }
    expect(runs.map(({ killed }) => killed)).toEqual([true, true])
  })

  it("#given two callers of one run #when both cancel #then the run ends with the second", async () => {
    const root = project()
    const { checks, runs, started } = heldChecks()
    const first = checks.check(join(root, "wrong.ts"), BUN)
    await started(1)
    const callers = [new AbortController(), new AbortController()]
    const answers = callers.map(({ signal }, index) =>
      checks.check(join(root, ["a.ts", "b.ts"][index] ?? ""), BUN, signal).catch((error: unknown) => error),
    )
    runs[0]?.finish()
    ;(await started(2)).finish()
    await first
    await started(3)

    callers[0]?.abort(new Error("first left"))
    expect(await answers[0]).toEqual(new Error("first left"))
    expect(runs[2]?.killed).toBe(false)
    callers[1]?.abort(new Error("second left"))
    expect(await answers[1]).toEqual(new Error("second left"))
    expect(runs[2]?.killed).toBe(true)
  })

  it.each(["look for `check`", "memory check"])(
    "#given a %s that does not answer #when the call's time is over or it is cancelled #then the caller has its answer and it is ended",
    async (stage) => {
      const root = project()
      const signals: AbortSignal[] = []
      const asked: (() => void)[] = []
      const hang = (signal: AbortSignal | undefined) =>
        new Promise<undefined>((resolve) => {
          if (signal) signals.push(signal)
          signal?.addEventListener("abort", () => resolve(undefined))
          asked.shift()?.()
        })
      const { checks, clock, runs } = heldChecks(
        stage === "memory check"
          ? { memoryCheck: (_root, _command, signal) => hang(signal) }
          : { hasCheck: (_bun, signal) => hang(signal) },
      )
      const isAsked = () => new Promise<void>((resolve) => asked.push(resolve))

      const firstAsked = isAsked()
      const late = checks.check(join(root, "a.ts"), BUN)
      await firstAsked
      clock.advanceBy(FILE_CHECK_CALL_TIMEOUT_MS)
      expect((await late)?.notChecked).toStartWith("no answer from bun check within 20s.")

      const secondAsked = isAsked()
      const caller = new AbortController()
      const cancelled = checks.check(join(root, "a.ts"), BUN, caller.signal).catch((error: unknown) => error)
      await secondAsked
      caller.abort(new Error("left"))
      expect(await cancelled).toEqual(new Error("left"))
      expect(signals.map(({ aborted }) => aborted)).toEqual([true, true])
      expect(runs).toEqual([])
    },
  )

  it("#given a memory check that refuses #when asked for #then nothing runs and the answer has the reason", async () => {
    delete process.env[CHECK_COMMAND_PREFIX_ENV]
    const root = project()
    const file = join(root, "a.ts")
    const asked: (readonly string[])[] = []
    const { checks, runs } = heldChecks({
      memoryCheck: async (directory, command) => {
        asked.push([directory, ...command])
        return "1.1 GB free."
      },
    })

    expect(await checks.check(file, BUN)).toEqual({
      items: [],
      notChecked: `1.1 GB free. Run \`bun check --no-script ${file}\` instead.`,
    })
    expect(asked).toEqual([[root, "/bin/bun", "check", "--no-script", "--no-pretty", "--noCheck=false", file]])
    expect(runs).toEqual([])
  })
})

describe("lsp_diagnostics on one file of a Bun project", () => {
  it("#given a type error #when diagnosed #then bun check answers, also in a project with a check script, and no language server is asked for", async () => {
    const root = createProject({ "bun.lock": "", "package.json": '{"scripts":{"check":"exit 0"}}', "src/x.ts": "" })
    const bun = createFakeBun({
      commands: ["check"],
      checkStdout: `${typeError("src/x.ts")}\n`,
      checkStderr: "Found 1 error in 1 file, checked 2 files [1ms]\n",
      checkExitCode: 1,
    })
    const result = await runWithRequestContext(createStandaloneMcpRequestContext({ cwd: root }), () =>
      executeLspDiagnostics({ filePath: "src/x.ts" }, undefined, {
        resolveBun: () => bun.path,
        fileChecks: new BunFileChecks(),
      }),
    )

    expect(result.content[0]?.text).toBe(
      "error[bun check] (TS2322) at 1:13: Type 'string' is not assignable to type 'number'.",
    )
    expect((result.details as LspDiagnosticsDetails).projectCommands).toEqual(["bun check"])
  })

  it("#given another kind of file, project or bun #when looked at #then bun check is not for it", async () => {
    const files = { "package.json": "{}", "src/wrong.ts": "", "src/x.js": "" }
    const isFor = async (root: string, file: string, commands: readonly "check"[]) => {
      const bun = createFakeBun({ commands })
      return (await new BunFileChecks().check(join(root, file), { resolveBun: () => bun.path })) !== undefined
    }
    const bunProject = createProject({ ...files, "bun.lock": "" })

    expect(await isFor(bunProject, "src/wrong.ts", ["check"])).toBe(true)
    expect(await isFor(bunProject, "src/x.js", ["check"])).toBe(false)
    expect(await isFor(bunProject, "src/wrong.ts", [])).toBe(false)
    expect(await isFor(createProject(files), "src/wrong.ts", ["check"])).toBe(false)
  })
})

const realBunHasCheck = Bun.spawnSync([process.execPath, "check", "--help"]).exitCode === 0

describe.skipIf(!realBunHasCheck)("BunFileChecks with the real bun check", () => {
  const WRONG = 'export const wrong: number = "x"\n'
  const strict = (options: object = {}, rest: object = {}) =>
    JSON.stringify({ compilerOptions: { strict: true, skipLibCheck: true, types: [], ...options }, ...rest })

  /** Each file's answer, all asked for at once: its error codes, or `not checked`, or `clean`. */
  async function answers(files: Record<string, string>, asked: readonly string[]) {
    const root = createProject({ "bun.lock": "", "package.json": "{}", ...files })
    const checks = new BunFileChecks()
    const results = await Promise.all(
      asked.map((file) => checks.check(join(root, file), { resolveBun: () => process.execPath })),
    )
    return results.map((result) =>
      result?.items.length ? result.items.map(({ code }) => code).join() : result?.notChecked ? "not checked" : "clean",
    )
  }

  it("#given one configuration for a workspace #when files of its packages are asked for #then each has its own answer", async () => {
    const files = {
      "tsconfig.json": strict(),
      "packages/a/package.json": '{"scripts":{"check":"exit 0"}}',
      "packages/a/wrong.ts": WRONG,
      "packages/a/clean.ts": 'import { wrong } from "./wrong"\nexport const copy = wrong\n',
      "packages/b/clean.ts": 'import { copy } from "../a/clean"\nexport const again: number = copy\n',
    }
    expect(await answers(files, ["packages/a/clean.ts", "packages/a/wrong.ts", "packages/b/clean.ts"])).toEqual([
      "clean",
      "TS2322",
      "clean",
    ])
  })

  it("#given files that no configuration includes #when asked for #then they are checked all the same", async () => {
    const files = {
      "tsconfig.json": strict({}, { include: ["src"] }),
      "src/in.ts": "export {}\n",
      "tools/wrong.ts": WRONG,
      "tools/clean.ts": "export const ok = 1\n",
    }
    expect(await answers(files, ["tools/clean.ts", "tools/wrong.ts"])).toEqual(["clean", "TS2322"])
  })

  it("#given skipLibCheck or noCheck #when a wrong file is asked for #then its error is found", async () => {
    const declaration = {
      "tsconfig.json": strict(),
      "wrong.d.ts": "export declare const wrong: Missing\n",
      "ok.d.ts": "export {}\n",
    }
    expect(await answers(declaration, ["wrong.d.ts", "ok.d.ts"])).toEqual(["TS2304", "clean"])
    expect(await answers({ "tsconfig.json": strict({ noCheck: true }), "wrong.ts": WRONG }, ["wrong.ts"])).toEqual([
      "TS2322",
    ])
  })

  it("#given a file that turns its check off #when asked for #then it is not called clean", async () => {
    const files = { "tsconfig.json": strict(), "off.ts": `// @ts-nocheck\n${WRONG}` }
    expect(await answers(files, ["off.ts"])).toEqual(["not checked"])
  })

  it("#given a syntax error #when files beside it and one that imports it are asked for #then only what was checked is called clean", async () => {
    const files = {
      "tsconfig.json": strict(),
      "syntax.ts": "export const half = (\n",
      "imports.ts": 'import { half } from "./syntax"\nexport const copy = half\n',
      "clean.ts": "export const ok = 1\n",
      "wrong.ts": WRONG,
    }
    expect(await answers(files, ["first.ts", "clean.ts", "syntax.ts", "imports.ts", "wrong.ts"])).toEqual([
      "not checked",
      "clean",
      "TS1109,TS1005",
      "not checked",
      "TS2322",
    ])
  })

  it("#given a configuration that names a type library that is not installed #when a file is asked for #then it is not called clean", async () => {
    const files = { "tsconfig.json": strict({ types: ["not-installed"] }), "clean.ts": "export const ok = 1\n" }
    expect(await answers(files, ["clean.ts"])).toEqual(["not checked"])
  })
})
