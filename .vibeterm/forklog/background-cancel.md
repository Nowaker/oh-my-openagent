# What background_cancel records, and an abort that is answered late

Branch `fix/cancel-record-on-commit`, by [`ses_d66e99fd0ffe66DO4aM1bhMGhJ`](https://portal.vibeterm.m1pro.ts.nowaker.net/session/ses_d66e99fd0ffe66DO4aM1bhMGhJ), 2026-12-25.

- `background_cancel` stores the tasks it cancelled as `state.metadata.cancelledTasks`: `[{ backgroundTaskId, sessionId?, statusBefore: "running" | "pending" }]`. The list grows with each cancel, as soon as the manager commits it, also when the cleanup after it throws. Vibeterm's collector reads it so that it doesn't resume a cancelled child.
- Known limit: OMO waits 10 s for OpenCode to abort a child. An abort answered after that leaves the task as it is, and the task ends the way its own run ends. The call reports a failed cancel and records nothing.
- Why the late answer doesn't count: `POST /session/:id/abort` answers `true` whatever happened, also when nothing was running. A child that finished by itself in the meantime would be reported as cancelled and its result withheld. Tried in `e0681bd52f` (branch `fix/cancel-outcome-record`), rejected in review.
- If it is ever wanted, it needs an answer from the engine that names the run it stopped, and one shared abort per run. No date.
