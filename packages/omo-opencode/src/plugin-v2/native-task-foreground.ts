import { scheduler } from "node:timers/promises"
import { z } from "zod"
import { log } from "../shared/logger"
import { isNativeSessionActive, readNativeTaskMessages } from "./native-task-output"
import type { NativeSession, NativeTaskContext, NativeTaskDependencies, NativeToolContext } from "./native-task-types"
import { NativeTaskError, readNativeTaskMetadata } from "./native-task-types"
import { waitForNativeTask } from "./native-task-wait"

type Outcome = { readonly state: "completed" | "error" | "cancelled"; readonly text: string }

/** What one foreground call owes its parent: the child's answer, or the one notice named here. */
const debtSchema = z.object({
  notice: z.string(),
  childID: z.string(),
  parentID: z.string(),
  messageID: z.string(),
  callID: z.string(),
  agent: z.string(),
  description: z.string(),
})
type Debt = z.infer<typeof debtSchema>

/** One call's hold on its child, taken before the child is admitted so that no stop of the caller is missed. */
export type ForegroundClaim = {
  readonly sessionID: string
  readonly context: NativeToolContext
  readonly caller: ReturnType<typeof watchCaller>
  readonly debt?: Debt
}

const DEBT_PREFIX = "foreground-task/"
const debtKey = (debt: Debt): string => `${DEBT_PREFIX}${debt.childID}/${debt.notice}`

/** How long an aborted call waits to learn that the user stopped its session. Without that word it was not a stop. */
const STOP_CONFIRMATION_MS = 60_000
/** Delays between attempts to report. A debt that outlasts them is picked up when the bridge next starts. */
const REPORT_RETRY_MS = [1_000, 5_000, 30_000, 120_000]

/**
 * Foreground tasks on an engine that runs every subagent in the background.
 *
 * Such a child starts without an engine notice: the engine would repeat the answer this call returns, and would wake a
 * parent the user just stopped. Each call instead stores its own debt before the child is admitted, and clears exactly
 * that one.
 *
 * The rule: one notice too many is fine, none is not. An answer settles its debt only once the engine has stored it as
 * the call's result, and a notice only once it is admitted. A crash in between repeats the report under the same message
 * ID, which the engine admits once.
 */
export function createForegroundTasks(ctx: NativeTaskContext, timing: NativeTaskDependencies["foregroundTiming"] = {}) {
  const closing = new AbortController()
  // Debts a call or a reporter in this process takes care of, and whether their child took a step meanwhile.
  const handled = new Map<string, boolean>()
  // Debts whose call has returned, by the parent whose next step shows whether its result was stored.
  const answered = new Map<string, Set<Debt>>()

  const clear = async (debt: Debt): Promise<void> => {
    await ctx.storage.remove(debtKey(debt))
    handled.delete(debt.notice)
  }

  const send = async (debt: Debt, outcome: Outcome): Promise<void> => {
    // The parent may have been deleted, moved, archived or stopped since the call, so it is looked up only now.
    const parent = await findSession(ctx, debt.parentID)
    if (!parent) return
    // A parent the user stopped or put away finds the notice when it next runs, but is not woken by it. As with the
    // engine's own notices, a stop that the engine is still carrying out at this moment doesn't show yet.
    const asleep =
      parent.time.archived !== undefined || (parent.outcome === "interrupted" && !isNativeSessionActive(parent))
    await ctx.session.synthetic({
      id: debt.notice,
      sessionID: parent.id,
      description: debt.description,
      text: `<background-result kind="subagent" sessionID="${debt.childID}" state="${outcome.state}" description="${debt.description}">\n${outcome.text}\n</background-result>`,
      metadata: { source: "subagent", childID: debt.childID, agent: debt.agent, state: outcome.state },
      ...(asleep ? { resume: false } : {}),
    })
  }

  /** Waits for the child and reports its end, unless the call's own result turns out to have been stored. */
  const report = async (debt: Debt): Promise<void> => {
    handled.set(debt.notice, false)
    // Read once, so that a repeated write still reports this end of the child and not a later one.
    let outcome: Outcome | undefined
    for (const delay of [0, ...(timing.reportRetryMs ?? REPORT_RETRY_MS)]) {
      try {
        if (delay > 0) await scheduler.wait(delay, { signal: closing.signal })
        if (!outcome) {
          if (await findSession(ctx, debt.childID))
            await ctx.session.wait({ sessionID: debt.childID }, { signal: closing.signal })
          const child = await findSession(ctx, debt.childID)
          // The engine refuses to read a deleted parent's messages, so whether it still exists comes first.
          if (!(await findSession(ctx, debt.parentID))) return await clear(debt)
          if (child && !isFinished(child)) {
            // A run cut short by a shutdown has no outcome yet. Its debt stays for the engine that finishes it.
            if (await wasNeverAdmitted(ctx, debt)) await clear(debt)
            break
          }
          if (await isAnswerStored(ctx, debt)) return await clear(debt)
          outcome = child
            ? await readOutcome(ctx, child, debt.parentID)
            : { state: "cancelled", text: "The subagent's session was deleted." }
        }
        closing.signal.throwIfAborted()
        await send(debt, outcome)
        return await clear(debt)
      } catch (error) {
        if (closing.signal.aborted) break
        log("[v2-bridge] foreground task report failed", { sessionID: debt.childID, error: String(error) })
      }
    }
    const stepped = handled.get(debt.notice)
    handled.delete(debt.notice)
    if (stepped && !closing.signal.aborted) void report(debt)
  }

  const watch = (debt: Debt): void => {
    if (handled.has(debt.notice)) handled.set(debt.notice, true)
    else void report(debt)
  }

  const scan = async (prefix: string): Promise<readonly Debt[]> => {
    const debts: Debt[] = []
    let after: string | undefined
    do {
      const page = await ctx.storage.scan({ prefix, ...(after === undefined ? {} : { after }) })
      for (const entry of page.entries) {
        const debt = debtSchema.safeParse(entry.value)
        if (debt.success) debts.push(debt.data)
        else log("[v2-bridge] unreadable foreground task debt", { key: entry.key, error: debt.error.message })
      }
      after = page.next
    } while (after !== undefined)
    return debts
  }

  // The call has to return before its session can settle, so an aborted call's child is dealt with after it.
  const stopWithCaller = async ({ sessionID, context, caller, debt }: ForegroundClaim): Promise<void> => {
    const stopped = await caller.stopped
    caller.dispose()
    try {
      if (stopped) {
        const result = await ctx.session.cancelChild?.({ sessionID, parentID: context.sessionID })
        if (result && result.status !== "unsupported") {
          if (debt) await clear(debt)
          return
        }
      }
    } catch (error) {
      log("[v2-bridge] foreground child stop failed", { sessionID, error: String(error) })
    }
    if (debt) await report(debt)
  }

  /** Ends a call that returns a result or an error of its own. */
  const conclude = (claimed: ForegroundClaim): void => {
    if (claimed.context.signal.aborted) return void stopWithCaller(claimed)
    claimed.caller.dispose()
    if (!claimed.debt) return
    const debts = answered.get(claimed.debt.parentID) ?? new Set()
    answered.set(claimed.debt.parentID, debts.add(claimed.debt))
  }

  return {
    claim(
      sessionID: string,
      context: NativeToolContext,
      notice?: { readonly agent: string; readonly description: string },
    ): ForegroundClaim {
      const caller = watchCaller(ctx, context, closing.signal, timing.stopConfirmationMs ?? STOP_CONFIRMATION_MS)
      if (!notice) return { sessionID, context, caller }
      const debt: Debt = {
        notice: `msg_${crypto.randomUUID().replaceAll("-", "")}`,
        childID: sessionID,
        parentID: context.sessionID,
        messageID: context.messageID,
        callID: context.id,
        ...notice,
      }
      handled.set(debt.notice, false)
      return { sessionID, context, caller, debt }
    },
    /** Stores what the call owes. The child may be admitted only after this. */
    async owe({ debt }: ForegroundClaim): Promise<void> {
      if (debt) await ctx.storage.set(debtKey(debt), debt)
    },
    conclude,
    /** The child's answer, or undefined once it is handed to the background, where its owed notice reports its end. */
    async answer(claimed: ForegroundClaim, handoffMs: number | undefined): Promise<string | undefined> {
      const { sessionID, context, caller, debt } = claimed
      let handedOver = false
      try {
        const elapsed =
          handoffMs === undefined
            ? await ctx.session.wait({ sessionID }, { signal: context.signal }).then(() => false)
            : await waitForNativeTask(ctx, { sessionID, context, timeout: handoffMs })
        const child = await ctx.session.get({ sessionID })
        if (elapsed || !isFinished(child)) {
          handedOver = true
          caller.dispose()
          if (debt) void report(debt)
          return undefined
        }
        const outcome = await readOutcome(ctx, child, context.sessionID)
        if (outcome.state === "completed") return outcome.text
        throw outcome.state === "cancelled"
          ? new NativeTaskError("native-child-cancelled", `Subagent cancelled (sessionID: ${sessionID})`)
          : new NativeTaskError("native-child-failed", `Subagent failed (sessionID: ${sessionID}): ${outcome.text}`)
      } finally {
        if (!handedOver) conclude(claimed)
      }
    },
    /** A session takes its next step: settles what its earlier calls answered, and reports what it still owes. */
    async step(sessionID: string, isChild: boolean): Promise<void> {
      try {
        const debts = answered.get(sessionID)
        for (const debt of debts ?? []) {
          if (await isAnswerStored(ctx, debt)) await clear(debt)
          else void report(debt)
          debts?.delete(debt)
        }
        if (debts?.size === 0) answered.delete(sessionID)
        if (isChild) for (const debt of await scan(`${DEBT_PREFIX}${sessionID}/`)) watch(debt)
      } catch (error) {
        log("[v2-bridge] foreground task settlement failed", { sessionID, error: String(error) })
      }
    },
    /** Takes up every debt an earlier engine left to a parent that now lives here, finished children included. */
    async recover(): Promise<void> {
      try {
        for (const debt of await scan(DEBT_PREFIX)) {
          try {
            const parent = await findSession(ctx, debt.parentID)
            if (!parent) await clear(debt)
            else if (parent.location.directory === ctx.location.directory) watch(debt)
          } catch (error) {
            // One failed lookup must not cost the other debts their report; this one's reporter tries it again.
            log("[v2-bridge] foreground task debt lookup failed", { sessionID: debt.childID, error: String(error) })
            watch(debt)
          }
        }
      } catch (error) {
        log("[v2-bridge] foreground task recovery failed", { error: String(error) })
      }
    },
    /** Stops every reporter. Their debts stay stored for the next start. */
    dispose: (): void => closing.abort(),
  }
}

const isFinished = (child: NativeSession): boolean => child.outcome !== undefined && !isNativeSessionActive(child)

/** How engines name a missing session to plugins: the public API's tag since v2.6, the internal one before. */
const MISSING_SESSION_TAGS: readonly unknown[] = ["SessionNotFoundError", "Session.NotFoundError"]

async function findSession(ctx: NativeTaskContext, sessionID: string): Promise<NativeSession | undefined> {
  try {
    return await ctx.session.get({ sessionID })
  } catch (error) {
    if (typeof error === "object" && error !== null && "_tag" in error && MISSING_SESSION_TAGS.includes(error._tag))
      return undefined
    throw error
  }
}

async function readOutcome(ctx: NativeTaskContext, child: NativeSession, parentID: string): Promise<Outcome> {
  if (child.outcome === "interrupted") return { state: "cancelled", text: "Subagent cancelled" }
  const boundary = readNativeTaskMetadata(child, parentID).ownMessagesSince
  const latest = (await readNativeTaskMessages(ctx, child.id, boundary)).findLast(
    (message) => message.type === "assistant",
  )
  if (child.outcome === "failed") return { state: "error", text: latest?.error?.message ?? "unknown error" }
  const text = latest?.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
  return { state: "completed", text: text || "Subagent completed without a text response." }
}

/** Whether the engine stored how the child ended as the call's result, and not a handover or an aborted call. */
async function isAnswerStored(ctx: NativeTaskContext, debt: Debt): Promise<boolean> {
  const state = await readCallState(ctx, debt)
  if (state?.status === "error") return state.error.type !== "aborted"
  return state?.status === "completed" && state.metadata?.["status"] === "completed"
}

/**
 * Whether the call ended before the engine admitted its child, which then never runs and has nothing to report.
 *
 * Missing messages alone don't prove it: an admitted prompt becomes a message only when the child starts. The engine
 * marks the child with its notice choice just before it admits that prompt. The call is read first, because a launch
 * that is still under way could admit the child between the two reads.
 */
async function wasNeverAdmitted(ctx: NativeTaskContext, debt: Debt): Promise<boolean> {
  const state = await readCallState(ctx, debt)
  if (state?.status !== "error" && state?.status !== "completed") return false
  const child = await ctx.session.get({ sessionID: debt.childID })
  if (child.metadata?.["subagentNotice"] !== undefined) return false
  const boundary = readNativeTaskMetadata(child, debt.parentID).ownMessagesSince
  return (await readNativeTaskMessages(ctx, child.id, boundary)).length === 0
}

/** The parent's tool call as the engine stored it. */
async function readCallState(ctx: NativeTaskContext, debt: Debt) {
  let cursor: string | undefined
  do {
    const page = await ctx.session.messages?.({
      sessionID: debt.parentID,
      limit: 50,
      ...(cursor ? { cursor } : { order: "desc" as const }),
    })
    const message = page?.data.find((entry) => entry.id === debt.messageID)
    if (message?.type === "assistant") {
      const call = message.content.find((part) => part.type === "tool" && part.id === debt.callID)
      return call?.type === "tool" ? call.state : undefined
    }
    cursor = page?.cursor.next ?? undefined
  } while (cursor)
  return undefined
}

/**
 * Tells whether the user stopped the caller's session, which is the only stop the engine names. An abort for any other
 * reason, such as a shutdown or a reloaded location, leaves the child to run on.
 */
function watchCaller(ctx: NativeTaskContext, context: NativeToolContext, runtime: AbortSignal, limitMs: number) {
  const closing = new AbortController()
  let limit: ReturnType<typeof setTimeout> | undefined
  const aborted = () => {
    limit = setTimeout(() => closing.abort(), limitMs)
  }
  if (context.signal.aborted) aborted()
  else context.signal.addEventListener("abort", aborted, { once: true })
  const stopped = (async () => {
    const events = ctx.event.subscribe({
      types: ["session.execution.interrupted"],
      signal: AbortSignal.any([closing.signal, runtime]),
    })
    for await (const event of events)
      if (event.data.sessionID === context.sessionID) return event.data.reason === "user"
    return false
  })().catch((error: unknown) => {
    log("[v2-bridge] foreground caller watch failed", { sessionID: context.sessionID, error: String(error) })
    return false
  })
  return {
    stopped,
    dispose: () => {
      context.signal.removeEventListener("abort", aborted)
      clearTimeout(limit)
      closing.abort()
    },
  }
}
