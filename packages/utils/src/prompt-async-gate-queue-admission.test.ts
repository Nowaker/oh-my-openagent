import { afterEach, describe, expect, mock, test } from "bun:test"
import { awaitWithinTestBudget } from "../../../test-support/test-deadline"
import {
  dispatchInternalPrompt,
  releaseAllPromptAsyncReservationsForTesting,
  releasePromptAsyncReservation,
} from "./prompt-async-gate"
import { schedulePromptQueueDrain } from "./prompt-async-gate/queue"
import type { InternalPromptDispatchArgs } from "./prompt-async-gate/types"

function trackHolds() {
  const holds = new Set<number>()
  const queueReleased = Promise.withResolvers<void>()
  const dispatchReleased = Promise.withResolvers<void>()
  let nextHold = 0
  const reserveDispatch = mock(() => {
    const hold = ++nextHold
    holds.add(hold)
    return {
      [Symbol.dispose]() {
        expect(holds.delete(hold)).toBe(true)
        if (hold === 1) queueReleased.resolve()
        if (hold === 2) dispatchReleased.resolve()
      },
    }
  })
  return { holds, reserveDispatch, queueReleased: queueReleased.promise, dispatchReleased: dispatchReleased.promise }
}

function queuedArgs(sessionID: string, client: Extract<InternalPromptDispatchArgs, { mode: "async" }>["client"]) {
  return {
    mode: "async",
    client,
    sessionID,
    source: "test:queue-admission",
    input: { path: { id: sessionID }, body: { parts: [] } },
    settleMs: 0,
    queueRetryMs: 30_000,
  } satisfies InternalPromptDispatchArgs
}

describe("opt-in prompt queue admission", () => {
  afterEach(releaseAllPromptAsyncReservationsForTesting)

  test("a busy session keeps one hold for deduped waiting work and a separate hold for a timed-out send", async () => {
    // given
    const sessionID = "ses_owner_busy_queue"
    const { holds, reserveDispatch, queueReleased, dispatchReleased } = trackHolds()
    const response = Promise.withResolvers<unknown>()
    let status = "busy"
    const promptAsync = mock(() => {
      expect([...holds]).toEqual([1, 2])
      return response.promise
    })
    const args = {
      ...queuedArgs(sessionID, { session: { status: async () => ({ [sessionID]: { type: status } }), promptAsync } }),
      reserveDispatch,
      dispatchTimeoutMs: 5,
    }

    // when
    expect((await dispatchInternalPrompt(args)).status).toBe("queued")
    expect((await dispatchInternalPrompt(args)).status).toBe("queued")

    // then
    expect([...holds]).toEqual([1])
    expect(reserveDispatch).toHaveBeenCalledTimes(1)
    expect(promptAsync).not.toHaveBeenCalled()
    status = "idle"
    schedulePromptQueueDrain(sessionID, 0)
    await awaitWithinTestBudget(queueReleased, "terminal queue removal after dispatch timeout")
    expect([...holds]).toEqual([2])
    expect(promptAsync).toHaveBeenCalledTimes(1)
    response.resolve(undefined)
    await awaitWithinTestBudget(dispatchReleased, "actual dispatch settlement")
    expect(holds.size).toBe(0)
  })

  test("a denied queue admission does not start preflight or leave a semantic blocker", async () => {
    // given
    class AdmissionRefused extends Error {}
    const refusal = new AdmissionRefused("owner closed")
    const shouldDispatch = mock(() => true)
    const promptAsync = mock(async () => "sent")
    const args = { ...queuedArgs("ses_owner_denied_queue", { session: { promptAsync } }), shouldDispatch }

    // when
    const result = await dispatchInternalPrompt({
      ...args,
      reserveDispatch: () => {
        throw refusal
      },
    })

    // then
    expect(result).toEqual({ status: "failed", error: refusal, dispatchAttempted: false, queueRetryable: false })
    expect(shouldDispatch).not.toHaveBeenCalled()
    expect(promptAsync).not.toHaveBeenCalled()
    expect(await dispatchInternalPrompt(args)).toEqual({ status: "dispatched", response: "sent" })
  })

  test.each(["allowed", "retryable"] as const)("removal during %s revalidation holds until settlement without sending or requeueing", async (outcome) => {
    // given
    const sessionID = `ses_owner_cancel_queue_${outcome}`
    const { holds, reserveDispatch, queueReleased } = trackHolds()
    const validating = Promise.withResolvers<void>()
    const decision = Promise.withResolvers<boolean>()
    const promptAsync = mock(async () => "sent")
    const args = queuedArgs(sessionID, { session: { promptAsync } })
    const attempt = dispatchInternalPrompt({
      ...args,
      reserveDispatch,
      durableRetry: true,
      shouldDispatch: () => {
        validating.resolve()
        return decision.promise
      },
    })
    await awaitWithinTestBudget(validating.promise, "queued dispatch revalidation")
    const nextTwo = Promise.withResolvers<string[]>()
    const sent: string[] = []
    for (const text of ["second", "third"]) {
      const later = await dispatchInternalPrompt({
        ...args,
        source: `test:queue-admission:${text}`,
        input: { path: { id: sessionID }, body: { parts: [{ type: "text", text }] } },
        postDispatchHoldMs: 1,
        client: {
          session: {
            async promptAsync() {
              sent.push(text)
              if (sent.length === 2) nextTwo.resolve([...sent])
            },
          },
        },
      })
      expect(later.status).toBe("queued")
    }

    // when
    expect(releasePromptAsyncReservation(sessionID, args.source)).toBe(true)

    // then
    expect([...holds]).toEqual([1])
    if (outcome === "allowed") decision.resolve(true)
    else decision.reject(new Error("transient revalidation failure"))
    expect(await attempt).toEqual({ status: "cancelled" })
    await awaitWithinTestBudget(queueReleased, "removed queue entry disposal")
    expect(promptAsync).not.toHaveBeenCalled()
    expect(await awaitWithinTestBudget(nextTwo.promise, "both queued successors")).toEqual(["second", "third"])
    expect(holds.size).toBe(0)
  })

  test("clearing the queue after revalidation times out keeps its actual preflight held", async () => {
    // given
    const { holds, reserveDispatch, queueReleased } = trackHolds()
    const decision = Promise.withResolvers<boolean>()
    const promptAsync = mock(async () => "sent")
    const result = await dispatchInternalPrompt({
      ...queuedArgs("ses_owner_clear_queue", { session: { promptAsync } }),
      reserveDispatch,
      dispatchTimeoutMs: 1,
      shouldDispatch: () => decision.promise,
    })
    expect(result.status).toBe("queued")

    // when
    releaseAllPromptAsyncReservationsForTesting()

    // then
    expect([...holds]).toEqual([1])
    decision.resolve(true)
    await awaitWithinTestBudget(queueReleased, "preflight settlement after queue reset")
    expect(holds.size).toBe(0)
    expect(promptAsync).not.toHaveBeenCalled()
  })
})

describe("a prompt the engine refused before admitting it", () => {
  afterEach(releaseAllPromptAsyncReservationsForTesting)

  test.each([
    { code: "execution-home-elsewhere", message: "the session lives on another machine" },
    { code: "ambiguous-session-authority", message: "the session's home is ambiguous" },
    { _tag: "OwnerSealed", generation: 3 },
  ])("is reported failed for %j, and the same prompt can be sent again at once", async (error) => {
    // given
    const answers: unknown[] = [{ error }, {}]
    const promptAsync = mock(async () => answers.shift())
    const args = queuedArgs("ses_refused", { session: { promptAsync } })

    // when
    const first = await dispatchInternalPrompt(args)
    const second = await dispatchInternalPrompt(args)

    // then
    expect(first).toMatchObject({ status: "failed", error })
    expect(second.status).toBe("dispatched")
    expect(promptAsync).toHaveBeenCalledTimes(2)
  })
})
