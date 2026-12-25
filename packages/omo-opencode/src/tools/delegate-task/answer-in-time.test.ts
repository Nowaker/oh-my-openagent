import { expect, test } from "bun:test"
import { answerInTime } from "./answer-in-time"

test("gives the answer, or nothing once the time is up, and passes a failure on", async () => {
  expect(await answerInTime(Promise.resolve("answer"))).toBe("answer")
  expect(await answerInTime(new Promise(() => {}), 1)).toBeUndefined()
  await expect(answerInTime(Promise.reject(new Error("locked")))).rejects.toThrow("locked")
})
