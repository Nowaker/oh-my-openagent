# Silent subagents are reported, never stopped

- By [`ses_d66e99fd0ffe66DO4aM1bhMGhJ`](https://portal.vibeterm.m1pro.ts.nowaker.net/session/ses_d66e99fd0ffe66DO4aM1bhMGhJ), branch `fix/task-ttl-queued-only`. From outside nobody can prove that a silent subagent hangs, so the parent gets one `[BACKGROUND TASK SILENT]` notice per silence and decides. `taskTtlMs` ends only tasks that are still queued; an unreadable status never ends a task.
- The reads behind the notice run beside the poll, after its completions and errors, at most one check per subagent at a time. Each read gets 5 seconds, and a check that failed is repeated after a minute, so a read that never answers holds up nobody else.
- The status is read once more right before the notice is queued. A notice that still waits for the parent is dropped when the subagent has gone on or ended meanwhile.
- An idle subagent without a result is reported only after its history was read in the same poll.

Accepted limits:

- After a restart of the tab a silence that was already reported may be reported again: what was told is kept in memory only.
- A request that fails and recovers between two polls is not seen as a retry, so the stages around it can restart the clock.
- An open tool call is looked for in the ten newest messages. With more prompts than that queued behind the running turn it is missed, and a tool that the engine's `stage` does not show either may be reported as silence.
- A running task whose session another process has taken over still ends at `taskTtlMs` in the old process; the new one delivers the result.
