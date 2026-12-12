import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from "bun:test"
import { OwnerWorkAdmissionError } from "../../features/running-jobs/owner-idle"
import { readConnectedProvidersCache, writeProviderModelsCache } from "../../shared/connected-providers-cache"
import { readModelCapabilitiesCache } from "../../shared/model-capabilities-cache"
import { createHook, triggerSessionCreated } from "./hook-test-fixture"
import { updateAndShowConnectedProvidersCacheStatus } from "./hook/connected-providers-status"
import { refreshModelCapabilitiesOnStartup } from "./hook/model-capabilities-status"

function ownerReservation() {
  const released = Promise.withResolvers<void>()
  const release = mock(() => released.resolve())
  const reserveOwnerWork = mock((): Disposable => ({ [Symbol.dispose]: release }))
  return { reserveOwnerWork, release, released: released.promise }
}

describe("startup owner work", () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  test.each(["held", "closed"] as const)("does not start or arm startup when admission is %s", (kind) => {
    const reserveOwnerWork = mock((): Disposable => {
      throw new OwnerWorkAdmissionError(kind)
    })
    const options = { showStartupToast: true, reserveOwnerWork }
    const readVersion = mock(() => "3.0.0")
    const { hook, mocks } = createHook(options, { getBundledVersion: readVersion })

    triggerSessionCreated(hook)

    expect(reserveOwnerWork).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
    expect(readVersion).not.toHaveBeenCalled()
    expect(mocks.refreshModelCapabilitiesOnStartup).not.toHaveBeenCalled()
    expect(mocks.runBackgroundUpdateCheck).not.toHaveBeenCalled()
  })

  test("disposal cancels a pending startup and releases its admission once", () => {
    const owner = ownerReservation()
    const options = { showStartupToast: true, reserveOwnerWork: owner.reserveOwnerWork }
    const { hook, mocks } = createHook(options)
    triggerSessionCreated(hook)
    expect(owner.reserveOwnerWork).toHaveBeenCalledTimes(1)
    expect(owner.release).not.toHaveBeenCalled()

    hook.dispose()
    hook.dispose()
    triggerSessionCreated(hook)
    jest.advanceTimersByTime(5000)

    expect(owner.release).toHaveBeenCalledTimes(1)
    expect(owner.reserveOwnerWork).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
    expect(mocks.showConfigErrorsIfAny).not.toHaveBeenCalled()
  })

  test("a fired startup stays admitted through updater rejection even if disposed", async () => {
    const owner = ownerReservation()
    const updateStarted = Promise.withResolvers<void>()
    const update = Promise.withResolvers<void>()
    const options = { autoUpdate: true, reserveOwnerWork: owner.reserveOwnerWork }
    const { hook } = createHook(options, {
      runBackgroundUpdateCheck: () => {
        updateStarted.resolve()
        return update.promise
      },
    })

    triggerSessionCreated(hook)
    expect(owner.reserveOwnerWork).toHaveBeenCalledTimes(1)
    jest.advanceTimersByTime(5000)
    await updateStarted.promise
    hook.dispose()
    expect(owner.release).not.toHaveBeenCalled()

    update.reject(new Error("fake updater failure"))
    await owner.released
    expect(owner.release).toHaveBeenCalledTimes(1)
  }, 2000)

  test("local-dev startup stays admitted after the status timeout until the real refresh settles", async () => {
    const owner = ownerReservation()
    const refreshStarted = Promise.withResolvers<void>()
    const refresh = Promise.withResolvers<Response>()
    const bannerShown = Promise.withResolvers<void>()
    const fetchMock = spyOn(globalThis, "fetch").mockImplementation(() => {
      refreshStarted.resolve()
      return refresh.promise
    })
    try {
      const options = { modelCapabilities: { refresh_timeout_ms: 10 }, reserveOwnerWork: owner.reserveOwnerWork }
      const { hook, mocks } = createHook(options, {
        getLocalDevVersion: () => "3.0.0-dev",
        refreshModelCapabilitiesOnStartup,
        showLocalDevToast: async () => bannerShown.resolve(),
      })

      triggerSessionCreated(hook)
      expect(owner.reserveOwnerWork).toHaveBeenCalledTimes(1)
      jest.advanceTimersByTime(5000)
      await refreshStarted.promise
      jest.advanceTimersByTime(10)
      await bannerShown.promise
      expect(owner.release).not.toHaveBeenCalled()
      expect(mocks.runBackgroundUpdateCheck).not.toHaveBeenCalled()

      refresh.resolve(Response.json({}))
      await owner.released
      expect(readModelCapabilitiesCache()?.models).toEqual({})
      expect(owner.release).toHaveBeenCalledTimes(1)
    } finally {
      fetchMock.mockRestore()
    }
  }, 2000)

  test.each(["existing", "missing"] as const)("waits for provider cache writes when the cache is %s", async (cache) => {
    if (cache === "existing") writeProviderModelsCache({ connected: [], models: {} })
    const owner = ownerReservation()
    const providerStarted = Promise.withResolvers<void>()
    const provider = Promise.withResolvers<{ data: { connected: string[] } }>()
    const bannerShown = Promise.withResolvers<void>()
    const { hook } = createHook(
      { reserveOwnerWork: owner.reserveOwnerWork },
      {
        getLocalDevVersion: () => "3.0.0-dev",
        showLocalDevToast: async () => bannerShown.resolve(),
        updateAndShowConnectedProvidersCacheStatus: (ctx, trackWork) => {
          const client = Object.assign(ctx.client, {
            provider: {
              list: () => {
                providerStarted.resolve()
                return provider.promise
              },
            },
            tui: { showToast: async () => undefined },
          })
          return updateAndShowConnectedProvidersCacheStatus({ ...ctx, client }, trackWork)
        },
      },
    )

    triggerSessionCreated(hook)
    jest.advanceTimersByTime(5000)
    await providerStarted.promise
    jest.advanceTimersByTime(10_000)
    await bannerShown.promise
    expect(owner.release).not.toHaveBeenCalled()

    provider.resolve({ data: { connected: ["fixture-provider"] } })
    await owner.released
    expect(readConnectedProvidersCache()).toEqual(["fixture-provider"])
    expect(owner.release).toHaveBeenCalledTimes(1)
  }, 2000)
})
