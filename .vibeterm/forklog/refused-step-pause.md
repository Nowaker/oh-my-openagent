# A parent hears nothing of the pause that repeats a refused step

By [`ses_d53094934ffelXtLzkvjBJnk5j`](https://portal.vibeterm.mini.ts.nowaker.net/session/ses_d53094934ffelXtLzkvjBJnk5j), branch `fix/refused-step-pause`, on top of `fix/adopted-run-notices`.

- When Claude's safety filter refuses a subagent's step, Vibeterm pauses the subagent, repeats the step and lifts the pause (`source.client` `vibeterm-cyber-escalation`). A poll that fell into that moment told the parent `[BACKGROUND TASK PAUSED]` and then `[BACKGROUND TASK RESUMED]`, about something it can't act on.
- Such a pause is passed over while it is younger than 5 minutes. An older one was left behind and is announced like any other pause.
- A passing pause between an announced one and the run leaves that `[BACKGROUND TASK RESUMED]` alone: the parent gets it once, when the subagent runs.
- If a passing pause a poll saw is lifted and nothing runs the subagent in the middle of its turn, the task ends as interrupted after the usual wait, as after an announced pause.
