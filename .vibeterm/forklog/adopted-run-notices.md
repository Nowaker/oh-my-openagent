# A paused subagent is RESUMED only once it runs

By [`ses_d62dc5dbcffe4NT1yWubfKxJjy`](https://portal.vibeterm.hania-arch.ts.nowaker.net/session/ses_d62dc5dbcffe4NT1yWubfKxJjy), branch `fix/adopted-run-notices`.

- A pause that is gone does not say that the subagent runs. Its parent gets `[BACKGROUND TASK RESUMED]` when a poll sees it busy or retrying. One that finished before a poll saw it run is reported by its result alone.
- An unpaused subagent that stays idle in the middle of its turn for 100 polls (about 5 minutes), with nothing waiting to run it, ends as interrupted, with that reason. Before, it was reported as RESUMED and then as COMPLETED, although nothing had run it. A new pause, Vibeterm's start queue included, starts the wait over; a running subagent, command or notice of its own holds it.
- A stored prompt that never starts keeps the task open: nothing says that it is lost, so the silence notice covers it.
