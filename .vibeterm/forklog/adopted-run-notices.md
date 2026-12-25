# A paused subagent is RESUMED only once it runs

By [`ses_d62dc5dbcffe4NT1yWubfKxJjy`](https://portal.vibeterm.hania-arch.ts.nowaker.net/session/ses_d62dc5dbcffe4NT1yWubfKxJjy), branch `fix/adopted-run-notices`.

- A pause that is gone does not say that the subagent runs. Its parent gets `[BACKGROUND TASK RESUMED]` when a poll sees it busy or retrying. One that finished before a poll saw it run is reported by its result alone.
- An unpaused subagent that stays idle in the middle of its turn for 100 polls (about 5 minutes), with nothing waiting to run it, ends as interrupted, with that reason. Before, it was reported as RESUMED and then as COMPLETED, although nothing had run it. A new pause, Vibeterm's start queue included, starts the wait over; so does a running subagent, command or notice of its own. Status, history and own work are read once more right before; a change or a failed read starts the wait over too. The subagent is not aborted: it is idle, and an abort could only hit a prompt that has just arrived. One without any output in its run, a step that has only started included, is not ended at all; the silence notice covers it.
- A turn that goes on after its run was ended that way, after another pause for example, is tracked as the subagent's next run, so its answer still reaches the parent, once. The step it was ended at counts as going on once it finishes, not when it is only stored again. The ended task is kept for that for up to 24 hours instead of ten minutes; it is lost when the opencode ends.
- A stored prompt that has not started after the same wait changes nothing here: the run before it settles as it always did, also when that run was cut off, and an answer to the prompt is a result of its own.
- At start an opencode takes over the runs of the one it replaced. That one may still answer while it shuts down, or hold the lock of a run, so the startup pass tries those again too, 5 s apart and at most `RUN_ADOPTION_RETRIES` times. It gave up after one look before, and the parent then heard nothing until its own next activity. An owner that lives on keeps its runs.

Open, not part of this branch:

- After an opencode is replaced, a parent can hear of the same pause two or three times: the new one sends the `[BACKGROUND TASK PAUSED]` that the old one still owed, and announces the pause of the subagent it takes over itself. Seen with a real opencode on 2026-12-25, before and after this change.
