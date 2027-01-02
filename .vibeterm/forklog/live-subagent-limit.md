# The limit of live subagents counts who is running

By [`ses_d5c9230c6ffex3nvkIMjBWedmH`](https://portal.vibeterm.mini.ts.nowaker.net/session/ses_d5c9230c6ffex3nvkIMjBWedmH), branch `live-subagent-count-0112`.

`background_task.maxLiveDescendantsPerRoot` (24) was checked against a number per root session that every start raised and every end lowered, in 14 places. Two kinds of subagents did only one half of it:

- A foreground child raised it and never lowered it, so a process refused a root session every further subagent after 24 foreground ones. That was meant when the setting was a total (`maxDescendants`); it has been a limit of live ones since.
- A continued background task did not raise it but lowered it when it ended, and so took away the count of another one that still ran.

The number is now worked out when it is needed: the tasks of that root that run or wait to start, and the calls that are about to start a child or wait for one in the foreground (`reserveSubagentSpawn`, which has one way out, `release`). A foreground child that moves to the background takes its root along and counts until it ends there.

- A continuation counts while it runs but is never refused, as before. One that still waits for a slot does not count.
- A child that is paused or parked does not count from the poll that sees it (every 3 s) until it goes on, which may pass the limit. 24 of them waiting for an account would otherwise block a session in which nobody works.
- Not counted, as before: a child continued in the foreground, a `look_at` with one model, and a task taken over after a restart, whose record does not name its root.
