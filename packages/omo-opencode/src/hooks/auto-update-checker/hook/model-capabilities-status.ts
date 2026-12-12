import type { ModelCapabilitiesConfig } from "../../../config/schema/model-capabilities"
import { refreshModelCapabilitiesCache } from "../../../shared/model-capabilities-cache"
import { log } from "../../../shared/logger"
import type { TrackStartupWork } from "../types"

const DEFAULT_REFRESH_TIMEOUT_MS = 5000

export async function refreshModelCapabilitiesOnStartup(
  config: ModelCapabilitiesConfig | undefined,
  trackWork?: TrackStartupWork,
): Promise<void> {
  if (config?.enabled === false) {
    return
  }

  if (config?.auto_refresh_on_start === false) {
    return
  }

  const timeoutMs = config?.refresh_timeout_ms ?? DEFAULT_REFRESH_TIMEOUT_MS
  const controller = trackWork ? new AbortController() : undefined

  let timeoutId: ReturnType<typeof setTimeout> | undefined
  try {
    const refresh = refreshModelCapabilitiesCache({
      sourceUrl: config?.source_url,
      ...(controller ? { fetchImpl: (input: string) => fetch(input, { signal: controller.signal }) } : {}),
    })
    trackWork?.(refresh)
    await Promise.race([
      refresh,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          const error = new Error("Model capabilities refresh timed out")
          reject(error)
          controller?.abort(error)
        }, timeoutMs)
      }),
    ])
  } catch (error) {
    const message = error instanceof Error ? String(error) : String(error)
    log("[auto-update-checker] Model capabilities refresh failed", { error: message })
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId)
    }
  }
}
