import { expect, jest, spyOn, test } from "bun:test"
import type { PluginInput } from "@opencode-ai/plugin"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { OwnerWorkAdmissionError, type ReserveOwnerWork } from "../features/running-jobs/owner-idle"
import { createSessionNotification } from "./session-notification"
import * as sender from "./session-notification-sender"
import * as utils from "./session-notification-utils"

const idleDelay = 50
const realSetImmediate = globalThis.setImmediate

function flushNotification(): Promise<void> {
  return new Promise((resolve) => realSetImmediate(resolve))
}

function fixture(initialRefusal?: OwnerWorkAdmissionError["kind"]) {
  jest.useFakeTimers()
  const platform = spyOn(sender, "detectPlatform").mockReturnValue("darwin")
  const warmup = spyOn(utils, "startBackgroundCheck").mockImplementation(() => {})
  const send = spyOn(sender, "sendSessionNotification").mockResolvedValue(undefined)
  const sound = spyOn(sender, "playSessionNotificationSound").mockResolvedValue(undefined)
  const held = new Set<symbol>()
  const released: symbol[] = []
  let refusal = initialRefusal
  const reserveOwnerWork: ReserveOwnerWork = () => {
    if (refusal) throw new OwnerWorkAdmissionError(refusal)
    const id = Symbol()
    held.add(id)
    return {
      [Symbol.dispose]() {
        released.push(id)
        held.delete(id)
      },
    }
  }
  const config = {
    reserveOwnerWork,
    idleConfirmationDelay: idleDelay,
    activityGracePeriodMs: 0,
    skipIfIncompleteTodos: false,
    enforceMainSessionFilter: false,
    playSound: true,
    soundPath: "fake.aiff",
  }
  const hook = createSessionNotification(unsafeTestValue<PluginInput>({ client: { session: {} } }), config)
  return {
    hook,
    warmup,
    send,
    sound,
    held,
    released,
    reopen: () => {
      refusal = undefined
    },
    emit: (type = "session.idle", sessionID = "ses_notification") => hook({ event: { type, properties: { sessionID } } }),
    [Symbol.dispose]() {
      jest.clearAllTimers()
      jest.useRealTimers()
      platform.mockRestore()
      warmup.mockRestore()
      send.mockRestore()
      sound.mockRestore()
    },
  }
}

test.each(["held", "closed"] as const)("%s admission schedules no idle notice or command discovery", async (kind) => {
  // given
  using f = fixture(kind)
  const timersBefore = jest.getTimerCount()

  // when
  await f.emit()

  // then
  expect(jest.getTimerCount()).toBe(timersBefore)
  expect(f.warmup).not.toHaveBeenCalled()
  expect(f.send).not.toHaveBeenCalled()
  if (kind === "held") {
    f.reopen()
    await f.emit()
    jest.advanceTimersByTime(idleDelay)
    await flushNotification()
    expect(f.send).toHaveBeenCalledTimes(1)
    expect(f.held.size).toBe(0)
  }
})

test.each(["message.updated", "session.deleted", "dispose"])(
  "%s releases only the unstarted idle notices it cancels",
  async (cancel) => {
    // given
    using f = fixture()
    await f.emit()
    await f.emit("session.idle", "ses_other_notification")
    expect(f.held.size).toBe(2)

    // when
    if (cancel === "dispose") {
      f.hook.dispose()
      f.hook.dispose()
      await f.emit()
    } else {
      await f.emit(cancel)
    }

    // then
    expect(f.released).toHaveLength(cancel === "dispose" ? 2 : 1)
    expect(f.held.size).toBe(cancel === "dispose" ? 0 : 1)
    jest.advanceTimersByTime(idleDelay)
    await flushNotification()
    expect(f.send).toHaveBeenCalledTimes(cancel === "dispose" ? 0 : 1)
    expect(f.held.size).toBe(0)
    expect(f.released).toHaveLength(2)
  },
)

test("a fired idle notice holds through send and sound despite activity and disposal", async () => {
  // given
  using f = fixture()
  const finishSend = Promise.withResolvers<void>()
  const finishSound = Promise.withResolvers<void>()
  f.send.mockReturnValue(finishSend.promise)
  f.sound.mockReturnValue(finishSound.promise)

  // when
  await f.emit()
  await f.emit()
  expect(f.held.size).toBe(1)
  jest.advanceTimersByTime(idleDelay - 1)
  expect(f.send).not.toHaveBeenCalled()
  jest.advanceTimersByTime(1)
  expect(f.send).toHaveBeenCalledTimes(1)
  await f.emit("message.updated")
  f.hook.dispose()

  // then
  expect(f.released).toHaveLength(0)
  expect(f.sound).not.toHaveBeenCalled()
  finishSend.resolve()
  await flushNotification()
  expect(f.sound).toHaveBeenCalledTimes(1)
  expect(f.released).toHaveLength(0)
  finishSound.resolve()
  await flushNotification()
  expect(f.held.size).toBe(0)
  expect(f.released).toHaveLength(1)
})

test("settlement from a deleted session cannot orphan its rebound idle timer", async () => {
  // given
  using f = fixture()
  const finishSend = Promise.withResolvers<void>()
  f.send.mockReturnValueOnce(finishSend.promise)
  await f.emit()
  const original = [...f.held]
  jest.advanceTimersByTime(idleDelay)
  expect(f.send).toHaveBeenCalledTimes(1)
  await f.emit("session.deleted")
  await f.emit()

  // when
  expect(f.held.size).toBe(2)
  finishSend.resolve()
  await flushNotification()

  // then
  expect(f.released).toEqual(original)
  expect(f.held.size).toBe(1)
  await f.emit("message.updated")
  expect(f.held.size).toBe(0)
  jest.advanceTimersByTime(idleDelay)
  expect(f.send).toHaveBeenCalledTimes(1)
  expect(f.released).toHaveLength(2)
})
