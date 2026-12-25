/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test"
import { readChildPause } from "./child-pause"

const PARENT = "ses_parent"
const status = (source: object, extra: object = {}) => ({
  type: "idle",
  paused: { at: 1, state: "paused", mode: "soft", source, ...extra },
})

describe("readChildPause holder", () => {
  test.each([
    ["the TUI", { kind: "tui" }, {}, "person"],
    ["Portal", { kind: "api", client: "portal" }, {}, "person"],
    ["a person, on a session above", { kind: "tui" }, { root: "ses_grandparent" }, "person"],
    ["the parent's pause tool", { kind: "tool", sessionID: PARENT, tool: "vibeterm_pause_turn" }, {}, "parent"],
    [
      "a transfer the parent's call started",
      { kind: "tool", sessionID: PARENT, tool: "vibeterm_pause_turn", client: "vibeterm.transfer:job_1" },
      {},
      "unrecorded",
    ],
    [
      "a Meridian restart",
      { kind: "tool", tool: "vibeterm_schedule_meridian_restart", client: "meridian-restart:mrr_1" },
      {},
      "unrecorded",
    ],
    [
      "another session's pause tool",
      { kind: "tool", sessionID: "ses_other", tool: "vibeterm_pause_turn" },
      {},
      "unrecorded",
    ],
    ["the parent's pause inherited from above", { kind: "tool", sessionID: PARENT }, { root: PARENT }, "unrecorded"],
    ["an API call without a client", { kind: "api" }, {}, "unrecorded"],
  ] as const)(
    "#given a pause set by %s #when it is read for its parent #then its holder is %s",
    (_name, source, extra, holder) => {
      // when
      const pause = readChildPause(status(source, extra), PARENT)

      // then
      expect(pause?.action).toBe("other")
      expect(pause?.holder).toBe(holder)
    },
  )

  test("#given the parent's own pause #when it is read without the parent's id #then it is not taken as the parent's", () => {
    expect(readChildPause(status({ kind: "tool", sessionID: PARENT }))?.holder).toBe("unrecorded")
  })

  test.each(["no_routable_account", "loaner_tier_unavailable"])("#given a park for %s #when it is read #then it is a park and has no holder", (client) => {
    const pause = readChildPause(status({ kind: "api", client }), PARENT)

    expect(pause?.action).toBe("park")
    expect(pause?.holder).toBeUndefined()
  })
})
