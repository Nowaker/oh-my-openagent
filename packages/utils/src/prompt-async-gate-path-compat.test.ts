/// <reference types="bun-types" />

import { afterEach, describe, expect, mock, test } from "bun:test"

import { awaitWithinTestBudget } from "../../../test-support/test-deadline"
import { dispatchInternalPrompt, releaseAllPromptAsyncReservationsForTesting } from "./prompt-async-gate"

type CompatPromptInput = {
  readonly path: { readonly id: string } | string
  readonly body: {
    readonly parts: readonly []
  }
}

function createPathSensitivePrompt(errorKind: "object" | "undefined" = "object") {
  const calls: CompatPromptInput[] = []
  const prompt = mock(async (input: CompatPromptInput) => {
    calls.push(input)
    if (typeof input.path !== "string") {
      throw new TypeError(`The "path" property must be of type string, got ${errorKind}`)
    }
    return { ok: true }
  })

  return { calls, prompt }
}

describe("dispatchInternalPrompt path compatibility", () => {
  afterEach(() => {
    releaseAllPromptAsyncReservationsForTesting()
  })

  test("#given sync prompt rejects object-form session path #when dispatching #then it retries with string-form path", async () => {
    // given
    const { calls, prompt } = createPathSensitivePrompt()
    const client = { session: { prompt } }

    // when
    const result = await dispatchInternalPrompt<CompatPromptInput>({
      mode: "sync",
      client,
      sessionID: "ses_sync_path_compat",
      source: "test:path-compat:sync",
      settleMs: 0,
      checkStatus: false,
      checkToolState: false,
      queueBehavior: "defer",
      input: {
        path: { id: "ses_sync_path_compat" },
        body: { parts: [] },
      },
    })

    // then
    expect(result.status).toBe("dispatched")
    expect(calls.map((call) => call.path)).toEqual([{ id: "ses_sync_path_compat" }, "ses_sync_path_compat"])
  })

  test("#given async prompt rejects object-form session path #when dispatching #then it retries with string-form path", async () => {
    // given
    const { calls, prompt } = createPathSensitivePrompt()
    const client = { session: { promptAsync: prompt } }

    // when
    const result = await dispatchInternalPrompt<CompatPromptInput>({
      mode: "async",
      client,
      sessionID: "ses_async_path_compat",
      source: "test:path-compat:async",
      settleMs: 0,
      checkStatus: false,
      checkToolState: false,
      queueBehavior: "defer",
      input: {
        path: { id: "ses_async_path_compat" },
        body: { parts: [] },
      },
    })

    // then
    expect(result.status).toBe("dispatched")
    expect(calls.map((call) => call.path)).toEqual([{ id: "ses_async_path_compat" }, "ses_async_path_compat"])
  })

  test("#given prompt rejects with 'got undefined' error #when dispatching #then it retries with string-form path", async () => {
    // given
    const { calls, prompt } = createPathSensitivePrompt("undefined")
    const client = { session: { promptAsync: prompt } }

    // when
    const result = await dispatchInternalPrompt<CompatPromptInput>({
      mode: "async",
      client,
      sessionID: "ses_async_path_compat_undef",
      source: "test:path-compat:async-undef",
      settleMs: 0,
      checkStatus: false,
      checkToolState: false,
      queueBehavior: "defer",
      input: {
        path: { id: "ses_async_path_compat_undef" },
        body: { parts: [] },
      },
    })

    // then
    expect(result.status).toBe("dispatched")
    expect(calls.map((call) => call.path)).toEqual([
      { id: "ses_async_path_compat_undef" },
      "ses_async_path_compat_undef",
    ])
  })

  test.each(["fulfilled", "rejected"] as const)("a %s path retry releases its dispatch hold only after the transport settles", async (outcome) => {
    // given
    const retryResponse = Promise.withResolvers<string>()
    const released = Promise.withResolvers<void>()
    const order: string[] = []
    const sessionID = `ses_hold_path_retry_${outcome}`

    // when
    const result = await dispatchInternalPrompt<CompatPromptInput>({
      mode: "async",
      client: {
        session: {
          promptAsync: ({ path }) => {
            if (typeof path !== "string") {
              order.push("invoke")
              return Promise.reject(new TypeError('The "path" property must be of type string, got object'))
            }
            order.push("retry")
            return retryResponse.promise
          },
        },
      },
      sessionID,
      source: "test:hold-path-retry",
      queueBehavior: "defer",
      settleMs: 0,
      dispatchTimeoutMs: 1,
      input: { path: { id: sessionID }, body: { parts: [] } },
      reserveDispatch: () => {
        order.push("reserve")
        return {
          [Symbol.dispose]() {
            order.push("release")
            released.resolve()
          },
        }
      },
      onDispatchStarted: () => {
        order.push("started")
      },
    })

    // then
    expect(result).toMatchObject({
      status: "failed",
      dispatchAttempted: true,
      error: expect.objectContaining({ message: expect.stringContaining("timed out") }),
    })
    expect(order).toEqual(["reserve", "invoke", "started", "retry"])
    if (outcome === "fulfilled") retryResponse.resolve("late response")
    else retryResponse.reject(new Error("late transport failure"))
    await awaitWithinTestBudget(released.promise, "dispatch hold release after path retry settlement")
    expect(order).toEqual(["reserve", "invoke", "started", "retry", "release"])
  })

  test.each(["defer", "enqueue"] as const)("%s returns the final reservation refusal without sending or recording a dispatch", async (queueBehavior) => {
    // given
    class DispatchRefused extends Error {}
    const refusal = new DispatchRefused("owner admission closed")
    const sessionID = `ses_reserve_refused_${queueBehavior}`
    const checked = Promise.withResolvers<void>()
    const decision = Promise.withResolvers<boolean>()
    const promptAsync = mock(async () => "sent")
    const onDispatchStarted = mock(() => {})
    const args = {
      mode: "async",
      client: { session: { promptAsync } },
      sessionID,
      source: "test:reservation-refused",
      queueBehavior,
      settleMs: 0,
      input: { path: { id: sessionID }, body: { parts: [] } },
      onDispatchStarted,
    } satisfies Parameters<typeof dispatchInternalPrompt<CompatPromptInput>>[0]
    let refuse = false

    // when
    const attempt = dispatchInternalPrompt<CompatPromptInput>({
      ...args,
      shouldDispatch: () => {
        checked.resolve()
        return decision.promise
      },
      reserveDispatch: () => {
        if (refuse) throw refusal
        return { [Symbol.dispose]() {} }
      },
    })
    await awaitWithinTestBudget(checked.promise, "pre-dispatch revalidation")
    refuse = true
    decision.resolve(true)

    // then
    const result = await attempt
    expect(result).toMatchObject({ status: "failed", dispatchAttempted: false })
    expect(result.status === "failed" && result.error).toBe(refusal)
    expect(promptAsync).not.toHaveBeenCalled()
    expect(onDispatchStarted).not.toHaveBeenCalled()
    expect(await dispatchInternalPrompt<CompatPromptInput>(args)).toEqual({ status: "dispatched", response: "sent" })
  })

  test("a throwing start hook preserves failure reporting but the reservation lasts through late transport rejection", async () => {
    // given
    const response = Promise.withResolvers<unknown>()
    const released = Promise.withResolvers<void>()
    let held = false
    const observerError = new Error("start hook failed")
    const sessionID = "ses_observer_error"

    // when
    const result = await dispatchInternalPrompt<CompatPromptInput>({
      mode: "async",
      client: { session: { promptAsync: () => response.promise } },
      sessionID,
      source: "test:observer-error",
      queueBehavior: "defer",
      settleMs: 0,
      input: { path: { id: sessionID }, body: { parts: [] } },
      reserveDispatch: () => {
        held = true
        return {
          [Symbol.dispose]() {
            held = false
            released.resolve()
          },
        }
      },
      onDispatchStarted: () => {
        throw observerError
      },
      retryDispatchFailure: (error) => error === observerError,
    })

    // then
    expect(result).toEqual({ status: "failed", error: observerError, dispatchAttempted: true, queueRetryable: true })
    expect(held).toBe(true)
    response.reject(new Error("late transport failure"))
    await awaitWithinTestBudget(released.promise, "dispatch hold release after transport rejection")
    expect(held).toBe(false)
  })
})
