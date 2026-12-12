/// <reference types="bun-types" />

import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test"
import { createHook, triggerSessionCreated } from "./hook-test-fixture"

const flushMicrotasks = async (count: number): Promise<void> => {
  for (let index = 0; index < count; index += 1) {
    await Promise.resolve()
  }
}

const runScheduledCheck = async (): Promise<void> => {
  jest.advanceTimersByTime(5000)
  await flushMicrotasks(8)
}

describe("auto-update-checker hook", () => {
  let cliRunMode: string | undefined
  beforeEach(() => {
    cliRunMode = process.env.OPENCODE_CLI_RUN_MODE
    delete process.env.OPENCODE_CLI_RUN_MODE
    jest.useFakeTimers()
  })
  afterEach(() => {
    jest.useRealTimers()
    if (cliRunMode === undefined) delete process.env.OPENCODE_CLI_RUN_MODE
    else process.env.OPENCODE_CLI_RUN_MODE = cliRunMode
  })

  test("schedules deferred check on session.created without parentID", async () => {
    // given
    const { hook, mocks } = createHook()

    // when
    triggerSessionCreated(hook)

    // then
    expect(jest.getTimerCount()).toBe(1)
    expect(mocks.showVersionToast).not.toHaveBeenCalled()
    expect(mocks.runBackgroundUpdateCheck).not.toHaveBeenCalled()

    // when
    await runScheduledCheck()

    // then
    expect(mocks.showVersionToast).toHaveBeenCalledTimes(1)
    expect(mocks.runBackgroundUpdateCheck).toHaveBeenCalledTimes(1)
  })

  test("does not schedule deferred check on session.created with parentID", async () => {
    // given
    const { hook, mocks } = createHook()

    // when
    triggerSessionCreated(hook, { info: { parentID: "parent-123" } })

    // then
    expect(jest.getTimerCount()).toBe(0)
    expect(mocks.showVersionToast).not.toHaveBeenCalled()
    expect(mocks.runBackgroundUpdateCheck).not.toHaveBeenCalled()
  })

  test("does not schedule deferred check on session.idle without session.created", async () => {
    // given
    const { hook, mocks } = createHook()

    // when
    hook.event({ event: { type: "session.idle" } })

    // then
    expect(jest.getTimerCount()).toBe(0)
    expect(mocks.showVersionToast).not.toHaveBeenCalled()
    expect(mocks.runBackgroundUpdateCheck).not.toHaveBeenCalled()
  })

  test("skips startup checks and toasts on session.created in CLI run mode", async () => {
    // given
    process.env.OPENCODE_CLI_RUN_MODE = "true"
    const { hook, mocks } = createHook({ isSisyphusEnabled: true, autoUpdate: true })

    // when
    triggerSessionCreated(hook)
    await runScheduledCheck()

    // then
    expect(jest.getTimerCount()).toBe(0)
    expect(mocks.showConfigErrorsIfAny).not.toHaveBeenCalled()
    expect(mocks.updateAndShowConnectedProvidersCacheStatus).not.toHaveBeenCalled()
    expect(mocks.refreshModelCapabilitiesOnStartup).not.toHaveBeenCalled()
    expect(mocks.showModelCacheWarningIfNeeded).not.toHaveBeenCalled()
    expect(mocks.showLocalDevToast).not.toHaveBeenCalled()
    expect(mocks.showVersionToast).not.toHaveBeenCalled()
    expect(mocks.runBackgroundUpdateCheck).not.toHaveBeenCalled()
  })

  test("runs all startup checks after deferred session.created check executes", async () => {
    // given
    const { hook, mocks } = createHook()

    // when
    triggerSessionCreated(hook)
    await runScheduledCheck()

    // then
    expect(mocks.showConfigErrorsIfAny).toHaveBeenCalledTimes(1)
    expect(mocks.updateAndShowConnectedProvidersCacheStatus).toHaveBeenCalledTimes(1)
    expect(mocks.refreshModelCapabilitiesOnStartup).toHaveBeenCalledTimes(1)
    expect(mocks.showModelCacheWarningIfNeeded).toHaveBeenCalledTimes(1)
    expect(mocks.showVersionToast).toHaveBeenCalledTimes(1)
    expect(mocks.runBackgroundUpdateCheck).toHaveBeenCalledTimes(1)
  })

  test("guards double execution across repeated session.created events", async () => {
    // given
    const { hook, mocks } = createHook()

    // when
    triggerSessionCreated(hook)
    triggerSessionCreated(hook)

    // then
    expect(jest.getTimerCount()).toBe(1)

    // when
    await runScheduledCheck()
    triggerSessionCreated(hook)

    // then
    expect(jest.getTimerCount()).toBe(0)
    expect(mocks.showConfigErrorsIfAny).toHaveBeenCalledTimes(1)
    expect(mocks.updateAndShowConnectedProvidersCacheStatus).toHaveBeenCalledTimes(1)
    expect(mocks.showModelCacheWarningIfNeeded).toHaveBeenCalledTimes(1)
    expect(mocks.showVersionToast).toHaveBeenCalledTimes(1)
    expect(mocks.runBackgroundUpdateCheck).toHaveBeenCalledTimes(1)
  })

  test("shows localDevToast when local dev version exists", async () => {
    // given
    const { hook, mocks } = createHook(
      {},
      {
        getLocalDevVersion: () => "3.0.0-dev",
      },
    )

    // when
    triggerSessionCreated(hook)
    await runScheduledCheck()

    // then
    expect(mocks.showConfigErrorsIfAny).toHaveBeenCalledTimes(1)
    expect(mocks.updateAndShowConnectedProvidersCacheStatus).toHaveBeenCalledTimes(1)
    expect(mocks.showModelCacheWarningIfNeeded).toHaveBeenCalledTimes(1)
    expect(mocks.showLocalDevToast).toHaveBeenCalledTimes(1)
    expect(mocks.showVersionToast).not.toHaveBeenCalled()
    expect(mocks.runBackgroundUpdateCheck).not.toHaveBeenCalled()
  })

  test("passes correct toast message with sisyphus enabled", async () => {
    // given
    const { hook, mocks } = createHook({ isSisyphusEnabled: true })

    // when
    triggerSessionCreated(hook)
    await runScheduledCheck()

    // then
    expect(mocks.showVersionToast).toHaveBeenCalledTimes(1)
    expect(mocks.showVersionToast).toHaveBeenCalledWith(expect.anything(), "3.0.0", expect.stringContaining("Sisyphus"))
  })

  // regression: issue #4211 - banner must show bundled (build-time) version, not the
  // potentially stale package.json sitting in OpenCode's plugin cache.
  test("banner shows bundled build-time version even when cached install drifts", async () => {
    // given: cached install reports an old version (simulating a stale plugin cache),
    //         bundled (build-time) reports the actually-loaded build's version
    const { hook, mocks } = createHook(
      {},
      {
        getCachedVersion: () => "4.0.0",
        getBundledVersion: () => "4.3.0",
        getLocalDevVersion: () => null,
      },
    )

    // when
    triggerSessionCreated(hook)
    await runScheduledCheck()

    // then: banner displays the bundled version, never the stale cached one
    expect(mocks.showVersionToast).toHaveBeenCalledTimes(1)
    expect(mocks.showVersionToast).toHaveBeenCalledWith(expect.anything(), "4.3.0", expect.any(String))
  })

  test("local dev version still wins over bundled version on the banner", async () => {
    // given
    const { hook, mocks } = createHook(
      {},
      {
        getBundledVersion: () => "4.3.0",
        getLocalDevVersion: () => "5.0.0-dev",
      },
    )

    // when
    triggerSessionCreated(hook)
    await runScheduledCheck()

    // then: localDev takes precedence so contributors see their working build
    expect(mocks.showLocalDevToast).toHaveBeenCalledTimes(1)
    expect(mocks.showLocalDevToast).toHaveBeenCalledWith(expect.anything(), "5.0.0-dev", expect.any(Boolean))
    expect(mocks.showVersionToast).not.toHaveBeenCalled()
  })

  test("banner falls back to cached version when the bundled version dep is absent", async () => {
    // given: an injected-deps caller predating getBundledVersion keeps the legacy banner
    const { hook, mocks } = createHook(
      {},
      {
        getBundledVersion: undefined,
        getCachedVersion: () => "3.9.9",
        getLocalDevVersion: () => null,
      },
    )

    // when
    triggerSessionCreated(hook)
    await runScheduledCheck()

    // then: the cached-version banner still renders instead of crashing the deferred check
    expect(mocks.showVersionToast).toHaveBeenCalledTimes(1)
    expect(mocks.showVersionToast).toHaveBeenCalledWith(expect.anything(), "3.9.9", expect.any(String))
  })
})
