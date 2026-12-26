# Silent subagents are reported, never stopped

- By [`ses_d66e99fd0ffe66DO4aM1bhMGhJ`](https://portal.vibeterm.m1pro.ts.nowaker.net/session/ses_d66e99fd0ffe66DO4aM1bhMGhJ), branch `fix/task-ttl-queued-only`. From outside nobody can prove that a silent subagent hangs, so the parent gets one `[BACKGROUND TASK SILENT]` notice per silence and decides. `taskTtlMs` ends only tasks that are still queued; an unreadable status never ends a task.
- The reads behind the notice run beside the poll, after its completions and errors, at most one check per subagent at a time. Each read is aborted after 5 seconds, and at shutdown; a check that failed is repeated after a minute, so a read that never answers holds up nobody else. What a poll saw counts only for the run, session and attempt it read.
- The status is read once more right before the notice is queued. A notice that still waits for the parent is dropped when the subagent has gone on or ended meanwhile.
- An idle subagent is reported only when it has no result and the poll has ruled out a waiting prompt, open todos and a goal, from what it could read.
- A subagent that answered with todos still open is completed after 40 idle polls, about two minutes, and its notice names them. The todo reminder may never come: Vibeterm refuses it for a subagent it has no continuation record of, and a prompt that `task` sends creates none, because it is marked as internal. The wait starts over when the subagent works, and doesn't run while a subagent, command or monitor of its own does. Team members keep waiting for their team.

Accepted limits:

- A task that shows no end keeps its slot until somebody cancels it; that is what the notice is for.
- After a restart of the tab a silence that was already reported may be reported again: what was told is kept in memory only.
- A request that fails and recovers between two polls is not seen as a retry, so the stages around it can restart the clock.
- An open tool call is looked for in the ten newest messages. With more prompts than that queued behind the running turn it is missed, and a tool that the engine's `stage` does not show either may be reported as silence.
- A running task whose session another process has taken over still ends at `taskTtlMs` in the old process; the new one delivers the result.
