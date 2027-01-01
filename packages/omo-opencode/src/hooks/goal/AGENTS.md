# src/hooks/goal/ -- Persistent Per-Session Goal

**Generated:** 2026-07-17

## OVERVIEW

15 files (8 impl + 7 tests). The `goal` Session Tier hook (event-based). Replaces the user-facing `ralph-loop` wiring (PR #6184 "goal-replaces-ralph"): `ralphLoop` was removed from `HookNameSchema` and `create-session-hooks.ts`, and `ralph_loop` is now a deprecated config passthrough. The `ralph-loop/` dir + `createRalphLoopHook` factory remain for migration only.

A goal is a per-session persistent objective. While `status: active`, each `session.idle` re-injects a continuation prompt that drives the agent toward the objective and forbids marking complete without a completion audit. The continuation prompt surfaces `tokensUsed` / `timeUsedSeconds` from the goal record.

Opt-in: requires `goal.enabled: true` (config) AND the `goal` hook enabled. Wired in [`create-session-hooks.ts`](../../plugin/hooks/create-session-hooks.ts); event dispatched via `event-hook-dispatcher.ts`; tools registered in `tool-registry-core-tools.ts`; `/goal` command parsed in `command-execute-before.ts` and `chat-message/loop-commands.ts`.

## KEY FILES

| File | Purpose |
|------|---------|
| `index.ts` | `createGoalHook(ctx, options) -> GoalHook`. `event` handler for `session.idle` (continuation), `session.error` + `message.updated` + `message.part.updated` (the user's stop) and `session.deleted` (clear). Re-entry guarded by `inFlightContinuations` Set |
| `controller.ts` | `createGoalController({projectDir})`. CRUD: set/get/pause/resume/clear/markComplete + `accountUsage` (token/time accrual, controller-only) + `updateTui`. Writes TUI mirror |
| `store.ts` | File persistence. Atomic write (tmp + rename). `readGoal` returns null on ENOENT or parse/schema failure. `STORE_VERSION = 1` |
| `types.ts` | Zod schemas: `GoalSchema`, `GoalStatusSchema` (`active|paused|complete`), `GoalFileSchema` (v1), tool snapshot/response schemas |
| `prompt.ts` | `buildContinuationPrompt` / `buildResumePrompt`. Objective wrapped in `<untrusted_objective>` (XML-escaped). Enforces completion audit before `update_goal status:complete` |
| `tools.ts` | `createGoalTools` -> `create_goal`, `update_goal`, `get_goal` ToolDefinitions. `session_id` optional (defaults to current session) |
| `validation.ts` | `validateObjective`: trim, non-empty, max 2000 chars. `InvalidObjectiveError` |
| `command-arguments.ts` | `parseGoalCommand` -> `show | clear | setStatus(active|paused) | setObjective` |

## STATE

- Primary: `.omo/goal/{encodeURIComponent(sessionID)}.json` (atomic).
- TUI mirror: `.omo/ulw-loop/{sessionID}/goals.json` (`TuiLoopSnapshot` v1), rewritten on every mutation.
- `session.deleted` clears the goal file.

## INTERFACE

```typescript
interface GoalHook {
  setGoal(sessionID, objective): Goal
  getGoal(sessionID): Goal | null
  pauseGoal(sessionID): Goal | null
  resumeGoal(sessionID): Goal | null
  clearGoal(sessionID): boolean
  markComplete(sessionID): Goal | null
  event(input): Promise<void>   // session.idle, session.error, message.updated, message.part.updated, session.deleted
  dispose(): void               // cancels waiting retries
}
```

## CONTINUATION DISPATCH

`session.idle` -> `buildContinuationPrompt(goal)` -> `dispatchInternalPrompt` (async gate, `settleMs: 150`, `queueBehavior: "defer"`, source `goal:idle-continuation`). Dispatch failures log via `console.warn` only; the prompt may still be accepted by another route. `inFlightContinuations` prevents re-entrant dispatches per session.

A stop by the user (ESC) holds the goal, from the stored turn or from `session.error` with an abort, until the user writes again. `message.updated` has no parts, so a message counts as the user's only once one of its `message.part.updated` events shows text a person wrote, a file, an agent or a subtask; an OMO prompt, a compaction request, a `noReply` note or one of Vibeterm's own notices (`isVibetermNotice`: a report on a watched session, by the job it names in its message metadata, or several notices delivered as one) does not release the goal, and neither does an unpause. `/goal` from the TUI is an ordinary command (no `native`), so its stored template text counts as the user writing. A prompt the user queued before the ESC and that runs after it is older than the stop and does not release the goal, and a prompt another session sends with `vibeterm_prompt_session` is plain text, so it counts as the user writing. An abort by OMO's own model fallback, which sends the turn again on another model, is no stop: both fallbacks abort through `abortForOwnFallback` (`hooks/shared/own-fallback-abort.ts`), which notes the session, and `session.error` uses up that note. It stays while the abort call is pending, at most 2 minutes, and expires 10 s after the call returned or failed. An abort that says the turn was to end (`error.data.endsTurn`, which Portal's Stop sets on an engine that knows it) or names the terminal as its sender is always a stop, and only such a one is saved with the goal (`stoppedAt`), so it also holds after a restart; a forced restart aborts through the API and then goes on. `setGoal` keeps a saved stop, since the agent (`create_goal`, `update_goal`, the `skill` tool) can set a goal too; a `/goal` the user sends lifts it with its own message. The stored turn is read from the newest 20 messages, and from 100 when those hold no assistant message; never without a limit, because the gate gives the check 5 s.

When a history read fails, the gate's or the hook's own, nothing was sent, so the hook tries again after 1, 5 and 15 s on a timer (`scheduleRetry`) and then waits for the next `session.idle`. Each retry checks that the goal is still active. `dispose` cancels the waiting retries and sends nothing more.

## NOTES

- `default_mode.goal: true` auto-creates a goal from the first main-session message (`chat-message/loop-commands.ts`).
- `accountUsage` accrues only while `status === active`; paused goals keep their accumulated totals.
- Known limit: an abort that a program sends through the API without `endsTurn` looks like Portal's Stop on an engine that does not store that field, so unless it is OMO's own fallback it holds the goal until the user writes or, after a restart, until a later turn has answered.
- Known limit: a stop is dated when its `session.error` arrives, so a prompt the user sends right after ESC can look older than the stop and then does not release the goal.
- Ralph Loop behavioral parity preserved via `default_max_iterations` (default 100).
