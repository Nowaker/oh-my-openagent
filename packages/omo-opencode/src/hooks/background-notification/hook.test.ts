import { describe, expect, test, mock } from "bun:test"

import { createBackgroundNotificationHook } from "./hook"

describe("createBackgroundNotificationHook", () => {
  test("#given unsupported event type #when event handler runs #then it does not forward to manager", async () => {
    //#given
    const handleEvent = mock(() => {})
    const hook = createBackgroundNotificationHook({
      handleEvent,
      injectPendingNotificationsIntoChatMessage: () => {},
    } as never)

    //#when
    await hook.event({ event: { type: "file.edited", properties: { file: "a.ts" } } })

    //#then
    expect(handleEvent).not.toHaveBeenCalled()
  })

  test("#given supported event type #when event handler runs #then it forwards to manager", async () => {
    //#given
    const handleEvent = mock(() => {})
    const hook = createBackgroundNotificationHook({
      handleEvent,
      injectPendingNotificationsIntoChatMessage: () => {},
    } as never)

    const event = { type: "message.part.delta", properties: { sessionID: "ses-1", field: "text", delta: "x" } }

    //#when
    await hook.event({ event })

    //#then
    expect(handleEvent).toHaveBeenCalledWith(event)
  })

  test.each(["message.removed", "message.part.removed"])("#given a %s event #when event handler runs #then the manager hears that a stored row is gone", async (type) => {
    const handleEvent = mock(() => {})
    const hook = createBackgroundNotificationHook({
      handleEvent,
      injectPendingNotificationsIntoChatMessage: () => {},
    } as never)
    const event = { type, properties: { sessionID: "ses-1", messageID: "msg-1" } }

    await hook.event({ event })

    expect(handleEvent).toHaveBeenCalledWith(event)
  })

  test("#given session.next stream event #when event handler runs #then it forwards to manager", async () => {
    //#given
    const handleEvent = mock(() => {})
    const hook = createBackgroundNotificationHook({
      handleEvent,
      injectPendingNotificationsIntoChatMessage: () => {},
    } as never)

    const event = { type: "session.next.text.delta", properties: { sessionID: "ses-1", delta: "x" } }

    //#when
    await hook.event({ event })

    //#then
    expect(handleEvent).toHaveBeenCalledWith(event)
  })

  test("#given todo.updated event #when event handler runs #then it forwards to manager", async () => {
    //#given
    const handleEvent = mock(() => {})
    const hook = createBackgroundNotificationHook({
      handleEvent,
      injectPendingNotificationsIntoChatMessage: () => {},
    } as never)

    const event = {
      type: "todo.updated",
      properties: {
        sessionID: "ses-1",
        todos: [{ id: "todo-1", content: "done", status: "completed", priority: "high" }],
      },
    }

    //#when
    await hook.event({ event })

    //#then
    expect(handleEvent).toHaveBeenCalledWith(event)
  })
})
