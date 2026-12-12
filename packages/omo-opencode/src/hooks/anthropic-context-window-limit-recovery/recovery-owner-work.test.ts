import { expect, test } from "bun:test"
import type { PluginInput } from "@opencode-ai/plugin"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { OwnerWorkAdmissionError, type ReserveOwnerWork } from "../../features/running-jobs/owner-idle"
import { MESSAGE_STORAGE, PART_STORAGE } from "../../shared/opencode-storage-paths"
import { createAnthropicContextWindowLimitRecoveryHook } from "./recovery-hook"
import { setupDelayedTimeoutMocks } from "./recovery-hook.test-support"

function fixture({ aggressive = false, emptyContent = false } = {}) {
  const sessionID = `ses_recovery_owner_work_${crypto.randomUUID()}`
  const error = emptyContent
    ? "messages.0: non-empty content required"
    : "prompt is too long: 250000 tokens > 200000 maximum"
  const model = { providerID: "anthropic", modelID: "claude-sonnet-4-6" }
  const first = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  const prompt = Promise.withResolvers<void>()
  const timers = setupDelayedTimeoutMocks()
  const fired = new Set<number>()
  const pendingTimers = () => {
    const canceled = new Set(timers.getClearTimeoutCalls())
    return timers.getScheduledTimeouts().flatMap((handle, index) => (
      fired.has(index) || canceled.has(handle) ? [] : [index]
    ))
  }
  const onlyPendingTimer = () => {
    const pending = pendingTimers()
    if (pending.length !== 1 || pending[0] === undefined) {
      throw new Error(`Expected exactly one remaining timer, got ${pending.length}`)
    }
    return pending[0]
  }
  const runTimer = (index: number) => {
    fired.add(index)
    timers.runScheduledTimeout(index)
  }
  let sessionStatus = "idle"
  let ownerSealed = false
  let reservations = 0
  let idleTransitions = 0
  let summarizeCalls = 0
  let toastCalls = 0
  let promptCalls = 0
  const reserveOwnerWork: ReserveOwnerWork = () => {
    if (ownerSealed) throw new OwnerWorkAdmissionError("held")
    reservations++
    return {
      [Symbol.dispose]() {
        if (--reservations === 0) idleTransitions++
      },
    }
  }
  const ctx = unsafeTestValue<PluginInput>({
    directory: process.cwd(),
    client: {
      session: {
        status: async () => ({ data: { [sessionID]: { type: sessionStatus } } }),
        messages: async () => ({ data: [{
          info: { role: "assistant", finish: "stop", ...model },
          parts: [{ type: "text", text: "previous answer" }],
        }] }),
        summarize: () => (++summarizeCalls === 1 ? first.promise : second.promise),
        promptAsync: () => { promptCalls++; return prompt.promise },
      },
      tui: { showToast: async () => { toastCalls++ } },
    },
  })
  const options = { pluginConfig: {}, reserveOwnerWork, experimental: { aggressive_truncation: aggressive } }
  const hook = createAnthropicContextWindowLimitRecoveryHook(ctx, options)
  const messageID = `msg_${sessionID}`
  const messageDir = join(MESSAGE_STORAGE, sessionID)
  const partDir = join(PART_STORAGE, messageID)
  return {
    timers,
    pendingTimers,
    onlyPendingTimer,
    runTimer,
    first,
    second,
    prompt,
    promptCalls: () => promptCalls,
    summarizeCalls: () => summarizeCalls,
    toastCalls: () => toastCalls,
    reservations: () => reservations,
    idleTransitions: () => idleTransitions,
    seal: () => { ownerSealed = true },
    release: () => { ownerSealed = false },
    setSessionBusy: () => { sessionStatus = "busy" },
    messageError: () => hook.event({ event: { type: "message.updated", properties: {
      info: { sessionID, role: "assistant", error, ...model },
    } } }),
    sessionEvent: (type: string) => hook.event({ event: { type, properties: { sessionID, error } } }),
    writeStoredMessage(output?: string) {
      mkdirSync(messageDir, { recursive: true })
      writeFileSync(join(messageDir, `${messageID}.json`), JSON.stringify({ id: messageID, role: "assistant" }))
      if (output !== undefined) {
        mkdirSync(partDir, { recursive: true })
        writeFileSync(join(partDir, "test-part.json"), JSON.stringify({
          id: "test-part", type: "tool", tool: "bash", state: { status: "completed", output },
        }))
      }
    },
    dispose: hook.dispose,
    async cleanup() {
      first.resolve()
      second.resolve()
      prompt.resolve()
      await flushCallbacks()
      hook.dispose()
      timers.restore()
      rmSync(messageDir, { recursive: true, force: true })
      rmSync(partDir, { recursive: true, force: true })
    },
  }
}

function flushCallbacks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

test("a sealed owner refuses both error events without leaving a future idle recovery", async () => {
  // given
  const f = fixture()
  f.first.resolve()
  f.second.resolve()
  f.seal()
  try {
    // when
    await f.messageError()
    await f.sessionEvent("session.error")
    f.release()
    await f.sessionEvent("session.idle")

    // then
    expect(f.timers.getScheduledTimeouts()).toHaveLength(0)
    expect(f.toastCalls()).toBe(0)
    expect(f.summarizeCalls()).toBe(0)
    expect(f.reservations()).toBe(0)
  } finally {
    await f.cleanup()
  }
})

test("the owner stays busy from delayed compaction through a failed summarize and its retry", async () => {
  // given
  const f = fixture()
  try {
    // when
    await f.sessionEvent("session.error")
    expect(f.reservations()).toBeGreaterThan(0)
    f.runTimer(f.onlyPendingTimer())
    await flushCallbacks()
    expect(f.summarizeCalls()).toBe(1)
    expect(f.reservations()).toBeGreaterThan(0)

    f.first.reject(new Error("rate limited"))
    await flushCallbacks()
    const retryTimer = f.onlyPendingTimer()
    expect(f.reservations()).toBeGreaterThan(0)
    expect(f.idleTransitions()).toBe(0)
    f.runTimer(retryTimer)
    await flushCallbacks()
    expect(f.summarizeCalls()).toBe(2)
    expect(f.reservations()).toBeGreaterThan(0)
    expect(f.idleTransitions()).toBe(0)

    f.second.resolve()
    await flushCallbacks()

    // then
    expect(f.reservations()).toBe(0)
    expect(f.idleTransitions()).toBe(1)
  } finally {
    await f.cleanup()
  }
})

test("assistant-only pending recovery stays busy even if delayed compaction sees an active session", async () => {
  // given
  const f = fixture()
  f.setSessionBusy()
  try {
    // when
    await f.messageError()
    expect(f.reservations()).toBeGreaterThan(0)
    await f.sessionEvent("session.error")
    f.runTimer(f.onlyPendingTimer())
    await flushCallbacks()

    // then
    expect(f.summarizeCalls()).toBe(0)
    expect(f.reservations()).toBeGreaterThan(0)
    await f.sessionEvent("session.compacted")
    expect(f.reservations()).toBe(0)
  } finally {
    await f.cleanup()
  }
})

test.each(["session.deleted", "session.compacted", "dispose"])("%s cancels a waiting summarize retry", async (cancel) => {
  // given
  const f = fixture()
  try {
    await f.sessionEvent("session.error")
    f.runTimer(f.onlyPendingTimer())
    await flushCallbacks()
    f.first.reject(new Error("rate limited"))
    await flushCallbacks()
    const retryTimer = f.onlyPendingTimer()
    expect(f.reservations()).toBeGreaterThan(0)

    // when
    if (cancel === "dispose") f.dispose()
    else await f.sessionEvent(cancel)
    expect(f.pendingTimers()).toHaveLength(0)
    f.runTimer(retryTimer)
    await flushCallbacks()

    // then
    expect(f.reservations()).toBe(0)
    expect(f.summarizeCalls()).toBe(1)
  } finally {
    await f.cleanup()
  }
})

test("deletion does not release a running summarize early or let its failure rearm recovery", async () => {
  const f = fixture()
  try {
    await f.sessionEvent("session.error")
    f.runTimer(f.onlyPendingTimer())
    await flushCallbacks()
    expect(f.summarizeCalls()).toBe(1)

    await f.sessionEvent("session.deleted")
    expect(f.reservations()).toBeGreaterThan(0)
    f.first.reject(new Error("deleted during summarize"))
    await flushCallbacks()

    expect(f.reservations()).toBe(0)
    expect(f.pendingTimers()).toHaveLength(0)
  } finally {
    await f.cleanup()
  }
})

test("empty-content repair keeps a pending retry covered before summarize starts", async () => {
  const f = fixture({ emptyContent: true })
  try {
    f.writeStoredMessage()
    await f.sessionEvent("session.error")
    f.runTimer(f.onlyPendingTimer())
    await flushCallbacks()
    const retryTimer = f.onlyPendingTimer()
    expect(f.summarizeCalls()).toBe(0)
    expect(f.reservations()).toBeGreaterThan(0)

    await f.sessionEvent("session.deleted")
    expect(f.pendingTimers()).toHaveLength(0)
    f.runTimer(retryTimer)
    await flushCallbacks()
    expect(f.summarizeCalls()).toBe(0)
    expect(f.reservations()).toBe(0)
  } finally {
    await f.cleanup()
  }
})

test.each(["cancel", "send"] as const)("aggressive follow-up stays covered until %s settles", async (outcome) => {
  const f = fixture({ aggressive: true })
  try {
    f.writeStoredMessage("a".repeat(600_010))
    await f.sessionEvent("session.error")
    f.runTimer(f.onlyPendingTimer())
    await flushCallbacks()
    const followUpTimer = f.onlyPendingTimer()
    expect(f.summarizeCalls()).toBe(0)
    expect(f.reservations()).toBeGreaterThan(0)
    expect(f.idleTransitions()).toBe(0)

    if (outcome === "cancel") {
      await f.sessionEvent("session.deleted")
      expect(f.pendingTimers()).toHaveLength(0)
      f.runTimer(followUpTimer)
      await flushCallbacks()
      expect(f.promptCalls()).toBe(0)
    } else {
      f.runTimer(followUpTimer)
      await flushCallbacks()
      expect(f.promptCalls()).toBe(1)
      expect(f.reservations()).toBeGreaterThan(0)
      f.runTimer(f.onlyPendingTimer())
      await flushCallbacks()
      expect(f.reservations()).toBeGreaterThan(0)
      f.prompt.resolve()
      await flushCallbacks()
    }
    expect(f.reservations()).toBe(0)
    expect(f.idleTransitions()).toBe(1)
  } finally {
    await f.cleanup()
  }
})
