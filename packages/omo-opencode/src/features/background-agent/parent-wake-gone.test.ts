import { expect, test } from "bun:test"
import type { PendingParentWake } from "./parent-wake-dedupe"
import { ParentWakeDispatchedTracker } from "./parent-wake-dispatched-tracker"
import { ParentWakePendingQueue } from "./parent-wake-pending-queue"
import { identifyRunWakePart, runWakePromptPart } from "./parent-wake-run-notice"

const SESSION = "ses_gone"
const NOTICE = "<system-reminder>\n[BACKGROUND TASK COMPLETED]\n<run-id>c14e3d40-62b2-4301-8f3e-acde182f0001</run-id>\n</system-reminder>"
const wake: PendingParentWake = { promptContext: {}, notifications: [NOTICE], shouldReply: true }

// What `hasPendingParentWake` counts is kept in these two stores. Whoever waits for the last of it hears of each way out.
test.each<[string, (stores: { tracker: ParentWakeDispatchedTracker; queue: ParentWakePendingQueue }) => () => void]>([
  ["a queued wake", ({ queue }) => {
    queue.queueWake(SESSION, NOTICE, {}, true)
    return () => queue.deleteWake(SESSION)
  }],
  ["a scheduled flush", ({ queue }) => {
    queue.scheduleFlush(SESSION, async () => {}, 60_000)
    return () => queue.clearTimer(SESSION)
  }],
  ["a wake being sent", ({ tracker }) => {
    tracker.markInFlight(SESSION, wake)
    return () => tracker.clearInFlight(SESSION)
  }],
  ["a sent notice without a run", ({ tracker }) => {
    tracker.trackWake(SESSION, wake, Date.now())
    return () => tracker.clearWake(SESSION)
  }],
  ["the receipt of a run's notice", ({ tracker }) => {
    tracker.trackWake(SESSION, { ...wake, dispatchedRunPrompt: runWakePromptPart(identifyRunWakePart(SESSION, NOTICE), false) }, Date.now())
    return () => tracker.settleRunNotice(SESSION, NOTICE)
  }],
  ["the last preparation of two", ({ tracker }) => {
    tracker.reserveNotificationPreparation(SESSION)
    tracker.reserveNotificationPreparation(SESSION)
    tracker.releaseNotificationPreparation(SESSION)
    return () => tracker.releaseNotificationPreparation(SESSION)
  }],
])("%s reports that it is gone", (_what, hold) => {
  const gone: string[] = []
  const onWakeGone = (sessionID: string) => { gone.push(sessionID) }
  const tracker = new ParentWakeDispatchedTracker({ failureRequeueWindowMs: 60_000, onFailureRequeueWindowElapsed: () => {}, onReceiptCheckDue: () => {}, onWakeGone })
  const queue = new ParentWakePendingQueue({ pendingRetryMs: 60_000, enqueueNotificationForParent: async () => {}, onWakeGone })
  try {
    const release = hold({ tracker, queue })
    expect(gone).toEqual([])
    release()
    expect(gone).toEqual([SESSION])
  } finally {
    tracker.shutdown()
    queue.shutdown()
  }
})
