import { log } from "../shared/logger"
import { isNativeSessionActive, readNativeTaskMessages } from "./native-task-output"
import type { NativeSession, NativeTaskContext, NativeToolContext } from "./native-task-types"
import {
  NATIVE_TASK_METADATA_KEY,
  NativeTaskError,
  nativeMetadataJson,
  readNativeTaskMetadata,
} from "./native-task-types"
import { waitForNativeTask } from "./native-task-wait"

type Outcome = { readonly state: "completed" | "error" | "cancelled"; readonly text: string }
/** One call's hold on its child, taken before the child is admitted so that no stop of the caller is missed. */
export type ForegroundClaim = {
  readonly sessionID: string
  readonly owner: symbol
  readonly context: NativeToolContext
  readonly caller: ReturnType<typeof watchCaller>
}

/**
 * Foreground tasks on an engine that runs every subagent in the background.
 *
 * Such a child starts without an engine notice: the engine would repeat the answer this call returns, and would wake a
 * parent the user just stopped. The child's metadata names the notice its parent is owed instead. That debt is settled
 * once, by the call's own result or by that notice, and outlives the engine: the child's next step picks it up again.
 */
export function createForegroundTasks(ctx: NativeTaskContext) {
  // The newest call or watcher that settles each child's debt in this process.
  const owners = new Map<string, symbol>()
  const own = (sessionID: string): symbol => {
    const owner = Symbol(sessionID)
    owners.set(sessionID, owner)
    return owner
  }
  const release = (sessionID: string, owner: symbol): void => {
    if (owners.get(sessionID) === owner) owners.delete(sessionID)
  }

  const report = async (sessionID: string, parentID: string, owner: symbol): Promise<void> => {
    try {
      await ctx.session.wait({ sessionID })
      const child = await ctx.session.get({ sessionID })
      // A run cut short by a shutdown has no outcome yet. Its debt stays for the engine that finishes it.
      if (owners.get(sessionID) !== owner || !isFinished(child)) return
      const task = readNativeTaskMetadata(child, parentID)
      if (task.owedNotice === undefined) return
      const outcome = await readOutcome(ctx, child, parentID)
      await ctx.session.synthetic({
        id: task.owedNotice,
        sessionID: parentID,
        description: task.description,
        text: `<background-result kind="subagent" sessionID="${sessionID}" state="${outcome.state}" description="${task.description}">\n${outcome.text}\n</background-result>`,
        metadata: { source: "subagent", childID: sessionID, agent: task.agent, state: outcome.state },
      })
      await settleDebt(ctx, sessionID)
    } catch (error) {
      log("[v2-bridge] foreground task report failed", { sessionID, error: String(error) })
    } finally {
      release(sessionID, owner)
    }
  }

  // The call has to return before its session can settle, so the child is stopped after it.
  const stopLater = ({ sessionID, owner, context, caller }: ForegroundClaim): void => {
    void stopWithCaller(ctx, caller, { sessionID, parentID: context.sessionID }).finally(() =>
      release(sessionID, owner),
    )
  }

  return {
    claim: (sessionID: string, context: NativeToolContext): ForegroundClaim => ({
      sessionID,
      owner: own(sessionID),
      context,
      caller: watchCaller(ctx, context),
    }),
    /** Ends a claim whose launch the engine completed, refused or lost to an aborted call. */
    async abandon(claimed: ForegroundClaim): Promise<void> {
      if (claimed.context.signal.aborted) return stopLater(claimed)
      claimed.caller.dispose()
      release(claimed.sessionID, claimed.owner)
      await settleDebt(ctx, claimed.sessionID).catch((error: unknown) =>
        log("[v2-bridge] foreground task settlement failed", { sessionID: claimed.sessionID, error: String(error) }),
      )
    },
    /** Resumes reporting for an owed child that runs without a caller, as after an engine restart. */
    watch(sessionID: string, parentID: string): void {
      if (!owners.has(sessionID)) void report(sessionID, parentID, own(sessionID))
    },
    /** The child's answer, or undefined once it is handed to the background, where its owed notice reports its end. */
    async answer(claimed: ForegroundClaim, handoffMs: number | undefined): Promise<string | undefined> {
      const { sessionID, owner, context, caller } = claimed
      let handedOver = false
      let stopping = false
      try {
        const elapsed =
          handoffMs === undefined
            ? await ctx.session.wait({ sessionID }, { signal: context.signal }).then(() => false)
            : await waitForNativeTask(ctx, { sessionID, context, timeout: handoffMs })
        const child = await ctx.session.get({ sessionID })
        if (elapsed || !isFinished(child)) {
          handedOver = true
          void report(sessionID, context.sessionID, owner)
          return undefined
        }
        const outcome = await readOutcome(ctx, child, context.sessionID)
        await settleDebt(ctx, sessionID)
        if (outcome.state === "completed") return outcome.text
        throw outcome.state === "cancelled"
          ? new NativeTaskError("native-child-cancelled", `Subagent cancelled (sessionID: ${sessionID})`)
          : new NativeTaskError("native-child-failed", `Subagent failed (sessionID: ${sessionID}): ${outcome.text}`)
      } catch (error) {
        if (context.signal.aborted) {
          stopping = true
          stopLater(claimed)
        }
        throw error
      } finally {
        if (!stopping) {
          caller.dispose()
          if (!handedOver) release(sessionID, owner)
        }
      }
    },
  }
}

const isFinished = (child: NativeSession): boolean => child.outcome !== undefined && !isNativeSessionActive(child)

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

async function settleDebt(ctx: NativeTaskContext, sessionID: string): Promise<void> {
  const { metadata } = await ctx.session.get({ sessionID })
  const task = metadata?.[NATIVE_TASK_METADATA_KEY]
  if (typeof task !== "object" || task === null || !("owedNotice" in task)) return
  await ctx.session.update({
    sessionID,
    metadata: nativeMetadataJson({ ...metadata, [NATIVE_TASK_METADATA_KEY]: { ...task, owedNotice: undefined } }),
  })
}

/**
 * Tells a stopped caller from an engine that is shutting down. Both abort the call, but only an engine that keeps
 * running goes on to settle the caller's turn or to start its next step.
 */
function watchCaller(ctx: NativeTaskContext, context: NativeToolContext) {
  const closing = new AbortController()
  const stopped = (async () => {
    const events = ctx.event.subscribe({
      types: [
        "session.execution.interrupted",
        "session.execution.succeeded",
        "session.execution.failed",
        "session.step.started",
      ],
      signal: closing.signal,
    })
    for await (const event of events) {
      if (event.data.sessionID !== context.sessionID || !context.signal.aborted) continue
      return event.type !== "session.execution.interrupted" || event.data.reason !== "shutdown"
    }
    return false
  })().catch((error: unknown) => {
    log("[v2-bridge] foreground caller watch failed", { sessionID: context.sessionID, error: String(error) })
    return false
  })
  return { stopped, dispose: () => closing.abort() }
}

async function stopWithCaller(
  ctx: NativeTaskContext,
  caller: ReturnType<typeof watchCaller>,
  child: { readonly sessionID: string; readonly parentID: string },
): Promise<void> {
  try {
    if (!(await caller.stopped)) return
    // The user stopped the parent. Forgive the debt first, so no notice wakes it again.
    await settleDebt(ctx, child.sessionID)
    await ctx.session.cancelChild?.(child)
  } catch (error) {
    log("[v2-bridge] foreground child stop failed", { sessionID: child.sessionID, error: String(error) })
  } finally {
    caller.dispose()
  }
}
