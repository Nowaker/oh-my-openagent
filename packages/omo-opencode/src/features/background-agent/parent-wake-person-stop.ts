import type { PendingParentWake } from "./parent-wake-dedupe"

/** The notices of a wake that came in before a person stopped the parent. They start no turn and get no reminder. */
export function noticesBeforeStop(wake: Pick<PendingParentWake, "notifications" | "arrivedAt">, stoppedAt: number): readonly string[] {
  return wake.notifications.filter((notice) => (wake.arrivedAt?.[notice] ?? 0) <= stoppedAt)
}
