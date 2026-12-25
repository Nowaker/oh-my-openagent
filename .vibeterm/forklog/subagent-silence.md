# Silent subagents are reported, never stopped

- By [`ses_d66e99fd0ffe66DO4aM1bhMGhJ`](https://portal.vibeterm.m1pro.ts.nowaker.net/session/ses_d66e99fd0ffe66DO4aM1bhMGhJ), branch `fix/task-ttl-queued-only`. From outside nobody can prove that a silent subagent hangs, so the parent gets one `[BACKGROUND TASK SILENT]` notice per silence and decides. `taskTtlMs` ends only tasks that are still queued; an unreadable status never ends a task.
- The reads behind the notice run beside the poll, after its completions and errors, at most one check per subagent at a time. Each read is aborted after 5 seconds, and at shutdown; a check that failed is repeated after a minute, so a read that never answers holds up nobody else. What a poll saw counts only for the run, session and attempt it read.
- The status is read once more right before the notice is queued. A notice that still waits for the parent is dropped when the subagent has gone on or ended meanwhile.
- An idle subagent is reported only when it has no result and the poll has ruled out a waiting prompt, open todos and a goal, from what it could read.
- A session counts as gone only when the server answers that it was not found (HTTP 404 or a `NotFoundError` body). Before, a server that could not be reached counted as gone, and that very body did not, because it carries neither a status nor a message at its top.

- A foreground wait (`task`, `call_omo_agent`, the unstable-model wait) that runs out of time hands its child to the background instead of cancelling it, once, with its concurrency slot. A child that ended in the same moment returns its result. `syncMaxAssistantTurns` still aborts: it stops a runaway loop, not a silence. An adopted child gets a `bg_` id of its own; the old ids came from the first characters of the session id, which sessions created within about 17 minutes share.
- An abort wins over a handover until the call answers: a child the background has already taken is then cancelled there, which frees its slot. The same holds for the unstable-model wait and for a `call_omo_agent` prompt that is still in flight. A prompt the gate has not sent yet is not sent any more, and the call says so.
- A foreground `task` waits for a free slot at most `syncPollTimeoutMs` and can be aborted meanwhile. At the limit it starts nothing and names who holds the slots; the work that holds them goes on.
- An adopted child gets the same ownership record as a launched one, before the call answers. After a restart, a child that still works is tracked again; one that ended meanwhile without a recorded result is reported as interrupted, as before.
- The unstable-model wait puts a failure the manager knows of before an answer it read, also one that comes during the last read. While the child's own subagents still run, its turn is not taken for the answer. The manager's notice stays independent of the call's result, so a result can be told twice but not get lost.
- The last look before a wait ends, the takeover and the read of the result give up after five seconds each, so a read that hangs cannot hold the call. A takeover that gave up writes nothing later.
- A `call_omo_agent` prompt that the gate has not sent when the limit passes is called off, and the call says that nothing was started. Only a child that was prompted moves to the background.
- `call_omo_agent` counts its limit from the moment it sends the prompt, not from when the prompt returns. Time paused while the prompt is in flight counts, because only the wait after it can see a pause.

Accepted limits:

- A task that shows no end keeps its slot until somebody cancels it; that is what the notice is for.
- After a restart of the tab a silence that was already reported may be reported again: what was told is kept in memory only.
- A request that fails and recovers between two polls is not seen as a retry, so the stages around it can restart the clock.
- An open tool call is looked for in the ten newest messages. With more prompts than that queued behind the running turn it is missed, and a tool that the engine's `stage` does not show either may be reported as silence.
- A running task whose session another process has taken over still ends at `taskTtlMs` in the old process; the new one delivers the result.
- A child that is tracked again after a restart does not count against the concurrency limit of its model, so one more than the limit can run until it ends.
