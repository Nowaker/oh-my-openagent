/// <reference types="bun-types" />
import { afterEach, beforeEach, expect, jest, test } from "bun:test"
import { withNativeWaitDeadline } from "./native-task-wait"

beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

test("waits the whole requested time, also beyond ten minutes", async () => {
  // given
  let deadline: AbortSignal | undefined
  const waiting = withNativeWaitDeadline(
    (signal) => {
      deadline = signal
      return new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)))
    },
    { signal: new AbortController().signal, timeout: 1_200_000 },
  )
  // when
  jest.advanceTimersByTime(1_199_999)
  // then
  expect(deadline?.aborted).toBe(false)
  jest.advanceTimersByTime(1)
  expect(await waiting).toEqual({ waitTimedOut: true })
})
