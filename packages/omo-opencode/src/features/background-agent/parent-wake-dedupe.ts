import { noticeField, noticeJobs } from "@oh-my-opencode/utils/background-notice"
import { resolveRegisteredAgentName } from "../claude-code-session-state"
import type { ParentWakeReceipt } from "../running-jobs/types"
import type { RunWakePart } from "./parent-wake-run-notice"

export type ParentWakePromptContext = {
  agent?: string
  model?: { providerID: string; modelID: string }
  variant?: string
  tools?: Record<string, boolean>
}

export type PendingParentWake = {
  promptContext: ParentWakePromptContext
  notifications: string[]
  shouldReply: boolean
  queuedAt?: number
  dispatchedAt?: number
  noReplyAdmittedAt?: number
  /** Notices already deposited in the parent by an admit-only dispatch; a later reply dispatch does not repeat them. */
  admittedNotifications?: string[]
  retainedReplyReceipts?: readonly ParentWakeReceipt[]
  dispatchedRunPrompt?: RunWakePart
  holdReason?: string
  toolCallDeferralStartedAt?: number
  allowEmptyAssistantTurnRetry?: boolean
  noAssistantOutputRetryCount?: number
  lostDispatchRetry?: boolean
  /** When a result an undo took back was queued anew: the prompt gate still knows its first prompt, which was the same. */
  sentAgainAt?: number
  gateHoldExpiresAt?: number
  gateHistoryLimit?: number
  keyedNotices?: readonly string[]
  displacedNotices?: readonly string[]
  /** The notices of a wake with `shouldReply` that were queued without a reply: they start no turn and get no reminder. */
  silentNotices?: readonly string[]
  /** When each notice came in: what came in before a person stopped the parent starts no turn. Without a time it did. */
  arrivedAt?: Readonly<Record<string, number>>
  /** A receipt for a notice sent over a day ago: it is never followed by a reminder. */
  oldReceipt?: true
}

export function resolveParentWakePromptContext(promptContext: ParentWakePromptContext): ParentWakePromptContext {
  const resolvedAgent = resolveRegisteredAgentName(promptContext.agent)
  return {
    ...promptContext,
    ...(resolvedAgent ? { agent: resolvedAgent } : {}),
    ...(promptContext.model ? { model: { ...promptContext.model } } : {}),
    ...(promptContext.tools ? { tools: { ...promptContext.tools } } : {}),
  }
}

export function cloneParentWake(wake: PendingParentWake): PendingParentWake {
  const promptContext = resolveParentWakePromptContext(wake.promptContext)
  return {
    promptContext,
    notifications: [...wake.notifications],
    shouldReply: wake.shouldReply,
    ...(wake.queuedAt !== undefined ? { queuedAt: wake.queuedAt } : {}),
    ...(wake.dispatchedAt !== undefined ? { dispatchedAt: wake.dispatchedAt } : {}),
    ...(wake.noReplyAdmittedAt !== undefined ? { noReplyAdmittedAt: wake.noReplyAdmittedAt } : {}),
    ...(wake.admittedNotifications !== undefined ? { admittedNotifications: [...wake.admittedNotifications] } : {}),
    ...(wake.retainedReplyReceipts !== undefined ? { retainedReplyReceipts: wake.retainedReplyReceipts } : {}),
    ...(wake.dispatchedRunPrompt !== undefined ? { dispatchedRunPrompt: wake.dispatchedRunPrompt } : {}),
    ...(wake.holdReason !== undefined ? { holdReason: wake.holdReason } : {}),
    ...(wake.toolCallDeferralStartedAt !== undefined
      ? { toolCallDeferralStartedAt: wake.toolCallDeferralStartedAt }
      : {}),
    ...(wake.allowEmptyAssistantTurnRetry !== undefined
      ? { allowEmptyAssistantTurnRetry: wake.allowEmptyAssistantTurnRetry }
      : {}),
    ...(wake.noAssistantOutputRetryCount !== undefined
      ? { noAssistantOutputRetryCount: wake.noAssistantOutputRetryCount }
      : {}),
    ...(wake.lostDispatchRetry !== undefined ? { lostDispatchRetry: wake.lostDispatchRetry } : {}),
    ...(wake.sentAgainAt !== undefined ? { sentAgainAt: wake.sentAgainAt } : {}),
    ...(wake.gateHoldExpiresAt !== undefined ? { gateHoldExpiresAt: wake.gateHoldExpiresAt } : {}),
    ...(wake.gateHistoryLimit !== undefined ? { gateHistoryLimit: wake.gateHistoryLimit } : {}),
    ...(wake.keyedNotices !== undefined ? { keyedNotices: wake.keyedNotices } : {}),
    ...(wake.displacedNotices !== undefined ? { displacedNotices: wake.displacedNotices } : {}),
    ...(wake.silentNotices !== undefined ? { silentNotices: wake.silentNotices } : {}),
    ...(wake.arrivedAt !== undefined ? { arrivedAt: wake.arrivedAt } : {}),
    ...(wake.oldReceipt ? { oldReceipt: true as const } : {}),
  }
}

/** Whether the parent owes this notice a turn, rather than only having it stored. */
export function noticeWantsReply(wake: Pick<PendingParentWake, "shouldReply" | "silentNotices">, notice: string): boolean {
  return wake.shouldReply && wake.silentNotices?.includes(notice) !== true
}

/** The merged notices that neither wake wants a reply for. */
export function silentNoticesOf(
  notices: readonly string[],
  wakes: readonly Pick<PendingParentWake, "notifications" | "shouldReply" | "silentNotices">[],
): readonly string[] {
  return notices.filter((notice) => !wakes.some((wake) => wake.notifications.includes(notice) && noticeWantsReply(wake, notice)))
}

export function isRedundantParentWake(latestWake: PendingParentWake, dispatchedWake: PendingParentWake): boolean {
  return (
    parentWakePromptContextMatches(latestWake, dispatchedWake) &&
    parentWakeReplyModeIsCovered(latestWake, dispatchedWake) &&
    parentWakeNotificationsAreCovered(latestWake, dispatchedWake)
  )
}

export function mergeParentWakeNotifications(
  existingNotifications: readonly string[],
  nextNotification: string,
): string[] {
  // Every background task notice carries its own result, so none replaces another; only exact repeats collapse.
  if (existingNotifications.includes(nextNotification)) {
    return [...existingNotifications]
  }
  return [...existingNotifications, nextNotification]
}

function parentWakePromptContextMatches(left: PendingParentWake, right: PendingParentWake): boolean {
  return JSON.stringify(left.promptContext) === JSON.stringify(right.promptContext)
}

function parentWakeReplyModeIsCovered(latestWake: PendingParentWake, dispatchedWake: PendingParentWake): boolean {
  return !latestWake.shouldReply || dispatchedWake.shouldReply
}

function parentWakeNotificationsAreCovered(latestWake: PendingParentWake, dispatchedWake: PendingParentWake): boolean {
  const dispatchedNotifications = new Set(dispatchedWake.notifications)
  return latestWake.notifications.every((notification) => dispatchedNotifications.has(notification))
}

export function isFailureParentWake(wake: Pick<PendingParentWake, "shouldReply" | "notifications" | "silentNotices">): boolean {
  return (
    wake.notifications.some((notification) =>
      noticeWantsReply(wake, notification) && isFailureNotice(notification),
    )
  )
}

function isFailureNotice(notification: string): boolean {
  const status = noticeField(notification, "call") === "background_task" ? noticeField(notification, "status") : undefined
  if (status === undefined) return getSystemReminderHeaderLines(notification).some(isBackgroundTaskFailureHeader)
  // A turn a person ended is no news to them, so it starts one no sooner than an answer does.
  const ends = noticeJobs(notification).map(({ fields }) => fields.status === "cancelled" && fields.ended_early ? "" : fields.status ?? status)
  return (ends.length > 0 ? ends : [status]).some((end) => /\b(?:failed|cancelled|interrupted)\b/.test(end))
}

function isBackgroundTaskFailureHeader(line: string): boolean {
  return (
    line === "[BACKGROUND TASK ERROR]" ||
    line === "[BACKGROUND TASK CANCELLED]" ||
    line === "[BACKGROUND TASK INTERRUPTED]"
  )
}

function getSystemReminderHeaderLines(notification: string): string[] {
  const lines = notification.split("\n")
  const firstContentLineIndex = lines.findIndex((line) => line.trim().length > 0)
  if (firstContentLineIndex === -1) {
    return []
  }

  const headerStartIndex =
    lines[firstContentLineIndex]?.trim() === "<system-reminder>" ? firstContentLineIndex + 1 : firstContentLineIndex
  const headerLines: string[] = []
  for (let index = headerStartIndex; index < lines.length; index++) {
    const line = lines[index]?.trim()
    if (!line || line === "</system-reminder>" || !/^\[[^\]]+\]$/.test(line)) {
      break
    }
    headerLines.push(line)
  }
  return headerLines
}
