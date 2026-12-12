import { expect, test } from "bun:test"

import { createOwnerIdleParticipant, OwnerWorkAdmissionError, type ReadOwnerIdleCounts } from "./owner-idle"

type Disposition = "admitted" | "held" | "closed"

function createHost() {
  let reader: ReadOwnerIdleCounts | undefined
  let countsDuringRegistration: ReturnType<ReadOwnerIdleCounts>
  let holds = 0
  let unregistrations = 0
  let disposition: Disposition = "admitted"
  return {
    read: () => reader?.(),
    countsDuringRegistration: () => countsDuringRegistration,
    holds: () => holds,
    unregistrations: () => unregistrations,
    setDisposition: (value: Disposition) => {
      disposition = value
    },
    register(readCounts: ReadOwnerIdleCounts): Disposable {
      countsDuringRegistration = readCounts()
      reader = readCounts
      return {
        [Symbol.dispose]() {
          reader = undefined
          unregistrations++
        },
      }
    },
    reserve() {
      if (disposition !== "admitted") return { kind: disposition }
      holds++
      return {
        kind: disposition,
        hold: {
          [Symbol.dispose]() {
            holds--
          },
        },
      }
    },
  }
}

function bindHost(host: object) {
  const participant = createOwnerIdleParticipant({ ownerQuiescence: { omoIdleV1: host } })
  if (participant === undefined) throw new Error("Expected a synchronous owner idle capability")
  return participant
}

const counts = { queuedTasks: 2, runningTasks: 3, pendingParentWakes: 5, monitors: 7 }

test("stock and mixed-version hosts without both synchronous methods supply no reservation", () => {
  const register = () => ({ [Symbol.dispose]() {} })
  const reserve = () => ({ kind: "held" })
  for (const input of [
    {},
    { ownerQuiescence: { register, reserve } },
    { ownerQuiescence: { omoIdleV1: { register } } },
    { ownerQuiescence: { omoIdleV1: { register: async () => register(), reserve } } },
    { ownerQuiescence: { omoIdleV1: { register, reserve: async () => reserve() } } },
  ]) {
    expect(createOwnerIdleParticipant(input)).toBeUndefined()
  }
})

test("a synchronous registration publishes exact counts only after installation and while coverage holds", () => {
  const host = createHost()
  const participant = bindHost(host)
  let covered = false
  participant.register(() => counts, () => covered)
  expect(host.read()).toBeUndefined()
  covered = true

  expect(host.countsDuringRegistration()).toBeUndefined()
  expect(host.read()).toEqual(counts)
})

test("a duplicate registration invalidates the original reader instead of replacing it", () => {
  const host = createHost()
  const participant = bindHost(host)
  participant.register(() => counts, () => true)

  expect(() => participant.register(() => counts, () => true)).toThrow()
  expect(host.read()).toBeUndefined()
})

test.each(["held", "closed"] as const)("%s admission refuses before work begins", (kind) => {
  const host = createHost()
  const participant = bindHost(host)
  host.setDisposition(kind)
  let entries = 0

  expect(() => {
    using hold = participant.reserveOwnerWork()
    entries++
  }).toThrow(new OwnerWorkAdmissionError(kind))
  expect(entries).toBe(0)
  expect(host.holds()).toBe(0)
})

test("admitted work stays held until the returned disposable leaves scope", () => {
  const host = createHost()
  const participant = bindHost(host)

  {
    using hold = participant.reserveOwnerWork()
    expect(host.holds()).toBe(1)
  }
  expect(host.holds()).toBe(0)
})

test("an asynchronous reservation result from a synchronous-looking method invalidates coverage", () => {
  const host = createHost()
  const participant = bindHost({ ...host, reserve: () => Promise.resolve({ kind: "held" }) })
  participant.register(() => counts, () => true)

  expect(participant.reserveOwnerWork).toThrow(TypeError)
  expect(host.read()).toBeUndefined()
})

test("an invalid registration handle never publishes the supplied reader", () => {
  const host = createHost()
  const participant = bindHost({
    ...host,
    register(readCounts: ReadOwnerIdleCounts) {
      return Promise.resolve(host.register(readCounts))
    },
  })

  expect(() => participant.register(() => counts, () => true)).toThrow(TypeError)
  expect(host.read()).toBeUndefined()
})

test("disposal hides one reader immediately and deregisters it only after shutdown settles", async () => {
  const first = createHost()
  const second = createHost()
  const participant = bindHost(first)
  participant.register(() => counts, () => true)
  bindHost(second).register(() => counts, () => true)
  const shutdown = Promise.withResolvers<boolean>()

  const disposing = participant.dispose(() => shutdown.promise)
  expect(first.read()).toBeUndefined()
  expect(first.unregistrations()).toBe(0)
  expect(second.read()).toEqual(counts)
  expect(participant.reserveOwnerWork).toThrow(new OwnerWorkAdmissionError("closed"))
  shutdown.resolve(true)
  await disposing

  expect(first.unregistrations()).toBe(1)
  expect(second.read()).toEqual(counts)
})

test("incomplete shutdown leaves the reader unknown and does not deregister it", async () => {
  const host = createHost()
  const participant = bindHost(host)
  participant.register(() => counts, () => true)

  await expect(participant.dispose(async () => false)).rejects.toThrow()
  expect(host.read()).toBeUndefined()
  expect(host.unregistrations()).toBe(0)
})
