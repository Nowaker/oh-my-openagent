/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"

import { OwnerWorkAdmissionError } from "../../features/running-jobs/owner-idle"

import {
  clearAstGrepSgProvisionTargetsForTesting,
  createAstGrepSgProvisionHook,
  type AstGrepSgProvisionDeps,
} from "./index"

function createDeps(events: string[], overrides: Partial<AstGrepSgProvisionDeps> = {}): AstGrepSgProvisionDeps {
  return {
    findSgBinary: () => null,
    homeDir: () => "/home/test",
    log: (message) => events.push(`log:${message}`),
    provisionSgBinary: async (input) => {
      events.push(`provision:${input.targetDir}`)
      return join(input.targetDir, "sg")
    },
    schedule: (task) => {
      events.push("scheduled")
      void task()
    },
    ...overrides,
  }
}

const sessionCreated = { event: { type: "session.created" } }

function createOwnerFence() {
  let reservations = 0
  return {
    count: () => reservations,
    reserveOwnerWork(): Disposable {
      reservations++
      return {
        [Symbol.dispose]() {
          reservations--
        },
      }
    },
  }
}

describe("createAstGrepSgProvisionHook", () => {
  afterEach(() => {
    clearAstGrepSgProvisionTargetsForTesting()
  })

  test("#given sg is missing #when session starts #then provisioning is scheduled for the OMO runtime directory", async () => {
    // given
    const events: string[] = []
    const hook = createAstGrepSgProvisionHook(createDeps(events, { arch: "x64", platform: "linux" }))

    // when
    hook.event({ event: { type: "session.created" } })
    await Promise.resolve()

    // then
    expect(events).toContain("scheduled")
    expect(events).toContain(`provision:${join("/home/test", ".omo", "runtime", "ast-grep", "linux-x64")}`)
  })

  test("#given sg already resolves #when session starts #then the probe releases its hold without scheduling", () => {
    // given
    const events: string[] = []
    const owner = createOwnerFence()
    const hook = createAstGrepSgProvisionHook(
      createDeps(events, {
        arch: "x64",
        findSgBinary: () => {
          events.push(`probe with ${owner.count()} hold`)
          return "/usr/bin/sg"
        },
        platform: "linux",
        reserveOwnerWork: owner.reserveOwnerWork,
      }),
    )

    // when
    hook.event({ event: { type: "session.created" } })

    // then
    expect(events).toEqual(["probe with 1 hold"])
    expect(owner.count()).toBe(0)
  })

  test("#given provisioning fails #when background work runs #then the session hook logs and never throws", async () => {
    // given
    const events: string[] = []
    const hook = createAstGrepSgProvisionHook(
      createDeps(events, {
        platform: "linux",
        arch: "x64",
        provisionSgBinary: async () => {
          throw new Error("download failed")
        },
      }),
    )

    // when
    expect(() => hook.event({ event: { type: "session.created" } })).not.toThrow()
    await Promise.resolve()

    // then
    expect(events).toContain("log:[ast-grep-sg-provision] Provisioning failed")
  })

  test.each(["held", "closed"] as const)("%s admission skips the binary probe and leaves the target retryable", (kind) => {
    // given
    const events: string[] = []
    const owner = createOwnerFence()
    let refused = true
    const deps = {
      ...createDeps(events, {
        findSgBinary: () => {
          events.push("probe")
          return null
        },
      }),
      reserveOwnerWork() {
        if (refused) throw new OwnerWorkAdmissionError(kind)
        return owner.reserveOwnerWork()
      },
    }
    const hook = createAstGrepSgProvisionHook(deps)

    // when
    hook.event(sessionCreated)
    expect(events).toEqual([])
    refused = false
    hook.event(sessionCreated)

    // then
    expect(events.filter((event) => event === "probe" || event === "scheduled")).toEqual(["probe", "scheduled"])
  })

  test.each(["success", "failure"] as const)(
    "the reservation and process-wide target survive active provisioning and disposal until %s",
    async (outcome) => {
      // given
      const owner = createOwnerFence()
      const tasks: Array<() => Promise<void>> = []
      const startedWithReservations: number[] = []
      let probes = 0
      const write = Promise.withResolvers<string>()
      const deps = {
        ...createDeps([], {
          findSgBinary: () => {
            probes++
            return null
          },
          schedule: (task) => {
            tasks.push(task)
          },
          provisionSgBinary: () => {
            startedWithReservations.push(owner.count())
            return write.promise
          },
        }),
        reserveOwnerWork: owner.reserveOwnerWork,
      }
      const hook = createAstGrepSgProvisionHook(deps)
      const sibling = createAstGrepSgProvisionHook(deps)

      // when
      hook.event(sessionCreated)
      expect(owner.count()).toBe(1)
      const start = tasks.shift()
      if (!start) throw new Error("expected a queued provisioner")
      expect(startedWithReservations).toEqual([])
      const running = start()
      hook.dispose()
      sibling.event(sessionCreated)
      expect(tasks).toEqual([])
      expect(owner.count()).toBe(1)
      expect(startedWithReservations).toEqual([1])
      if (outcome === "success") write.resolve("/home/test/sg")
      else write.reject(new Error("write failed"))
      await running

      // then
      expect(owner.count()).toBe(0)
      sibling.event(sessionCreated)
      expect(tasks).toEqual([])
      expect(probes).toBe(1)
    },
  )

  test("disposal leaves an uncancellable scheduled callback reserved until it finishes", async () => {
    // given
    const owner = createOwnerFence()
    const tasks: Array<() => Promise<void>> = []
    const startedWithReservations: number[] = []
    const deps = {
      ...createDeps([], {
        schedule: (task) => {
          tasks.push(task)
        },
        provisionSgBinary: async () => {
          startedWithReservations.push(owner.count())
          return "/home/test/sg"
        },
      }),
      reserveOwnerWork: owner.reserveOwnerWork,
    }
    const hook = createAstGrepSgProvisionHook(deps)

    // when
    hook.event(sessionCreated)
    expect(owner.count()).toBe(1)
    hook.dispose()
    expect(owner.count()).toBe(1)
    const start = tasks.shift()
    if (!start) throw new Error("expected a queued provisioner")
    await start()

    // then
    expect(startedWithReservations).toEqual([1])
    expect(owner.count()).toBe(0)
  })

  test("disposal cancels only its own unstarted default timer and frees its target for a replacement", async () => {
    // given
    const owner = createOwnerFence()
    const started: string[] = []
    const unrelatedStarted = Promise.withResolvers<void>()
    const replacementStarted = Promise.withResolvers<void>()
    const { schedule: _schedule, ...deps } = createDeps([])
    const cancelled = createAstGrepSgProvisionHook({
      ...deps,
      reserveOwnerWork: owner.reserveOwnerWork,
      provisionSgBinary: async () => {
        started.push("cancelled")
        return "/home/test/sg"
      },
    })
    const unrelated = createAstGrepSgProvisionHook({
      ...deps,
      homeDir: () => "/home/other-test",
      reserveOwnerWork: owner.reserveOwnerWork,
      provisionSgBinary: async () => {
        started.push("unrelated")
        unrelatedStarted.resolve()
        return "/home/other-test/sg"
      },
    })
    const replacement = createAstGrepSgProvisionHook({
      ...deps,
      reserveOwnerWork: owner.reserveOwnerWork,
      provisionSgBinary: async () => {
        started.push("replacement")
        replacementStarted.resolve()
        return "/home/test/sg"
      },
    })

    // when
    cancelled.event(sessionCreated)
    unrelated.event(sessionCreated)
    expect(owner.count()).toBe(2)
    cancelled.dispose()
    cancelled.dispose()
    cancelled.event(sessionCreated)
    expect(owner.count()).toBe(1)
    replacement.event(sessionCreated)
    await Promise.all([unrelatedStarted.promise, replacementStarted.promise])

    // then
    expect([...started].sort()).toEqual(["replacement", "unrelated"])
  }, 2_000)
})
