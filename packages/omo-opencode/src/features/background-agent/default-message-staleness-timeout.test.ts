declare const require: (name: string) => any
const { describe, expect, test } = require("bun:test")

import { DEFAULT_MESSAGE_STALENESS_TIMEOUT_MS } from "./constants"

describe("DEFAULT_MESSAGE_STALENESS_TIMEOUT_MS", () => {
  test("uses a 60 minute default", () => {
    // #given
    const expectedTimeout = 60 * 60 * 1000

    // #when
    const timeout = DEFAULT_MESSAGE_STALENESS_TIMEOUT_MS

    // #then
    expect(timeout).toBe(expectedTimeout)
  })
})
