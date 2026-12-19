# Red-test follow-ups

Load-sensitive or flaky tests found during fork validation. Each entry names the evidence and the next step; fix on its own branch off the integration branch, never inside an unrelated feature branch.

## Git fixture setup timeouts under host load (open)

- Found: 2026-11-17, W14 ([`ses_e295e6a5bffe26sVuR2I7T5GhC`](https://portal.vibeterm.desktop.ts.nowaker.net/session/ses_e295e6a5bffe26sVuR2I7T5GhC)), m4max full suite at `fe9029d9cc` (branch `fix/v2-session-location-cwd-v5175`, fast-forwarded onto `origin/v2` the same day). Coordinator classified the rows as environmental, not caused by the candidate.
- Tests (12 rows):
  - `packages/omo-opencode/src/cli/worktree-sweep/worktree-sweep.test.ts`: 11 rows (classification x3, `--older-than` x2, `--apply` x5, output x1). Its `git()` fixture helper runs `spawnSync("git", ...)` with `timeout: GIT_COMMAND_TIMEOUT_MS` (`10_000`, line 17). Every failure is that helper's `git worktree add` dying with `spawnSync git ETIMEDOUT` after ~10s; on an unloaded host the same tests take 0.1-2.1s.
  - `packages/omo-senpi/src/components/thread/worktree/worktree-cleanup.test.ts`: "L1: a worktree create that fails part way leaves nothing behind", hit bun's 20s test timeout while its real `git worktree add` ran.
- Conditions: another session's full `bun test` ran on m4max at the same time (06:55-07:00 CST); 1-min load 11-25. Both files pass 39/0 alone at `fe9029d9cc` and at `99d3756e98`.
- Evidence (m4max): `~/projects/nowaker/opencode-tools/.vibeterm/tmp/opencode/w14-triage-v5175-cand-fe902.log` and `.fails.txt`; `w14-diag-{fe9,base}-worktree-files.log`.
- Next step: make the fixture budget not depend on host load: one bound for the whole fixture setup rather than 10s per git call, or a per-call limit sized for a loaded CI host, keeping the setup-phase error message. Verify by running both files under a parallel CPU/IO load and once alone.

## Interrupted task recovery fails after other background-agent files (open)

- Found: 2026-12-18 by [`ses_d78f8091effe4UDeJOVysjP2Hc`](https://portal.vibeterm.mini.ts.nowaker.net/session/ses_d78f8091effe4UDeJOVysjP2Hc) on the mini at `038ca41859`: `bun test src/features/background-agent/ src/features/running-jobs/` in `packages/omo-opencode` (scratch HOME/TMPDIR, `env -i`) fails 3 rows of `src/features/running-jobs/interrupted-task-recovery.test.ts` ("followed by a failed reply" and "followed by unrelated output" time out at 5 s; "present in an unkeyed grouped notice" fails fast). The file passes 8/0 alone. The whole-package run fails the same rows.
- Likely cause: the test swaps `process.env.XDG_DATA_HOME` per case while module-level state from earlier files (run stores, prompt-gate reservations, timers) survives into it.
- 2026-12-18 by [`ses_d783573cbffeOwpaBMyBIiu08i`](https://portal.vibeterm.mini.ts.nowaker.net/session/ses_d783573cbffeOwpaBMyBIiu08i) on the mini: `bun test packages/omo-opencode/src/features/running-jobs` alone (no background-agent files) fails the same rows, 3-4 per run, at `47fc7ea524` and with `wake-retry-cadence`; the file alone passes 8/0 on both. So the leaking file is among the other five `running-jobs` test files.
- Next step: run the file after each earlier file to find the one that leaks state, then reset that state in the leaking file's teardown or in this test's setup.

## Monitor notices route by the newest message, not the session row (open)

- Found: 2026-12-19 by [`ses_d720e55dbffey3HX3GSC4HIzZW`](https://portal.vibeterm.m2pro.ts.nowaker.net/session/ses_d720e55dbffey3HX3GSC4HIzZW) while fixing the background-task notice route (`fa80783367`), for coordinator [`ses_ef8235798ffejGr4sa22eXmVNv`](https://portal.vibeterm.m4max.ts.nowaker.net/session/ses_ef8235798ffejGr4sa22eXmVNv). Not a red test: a behavior follow-up recorded here because the fork has no other follow-ups file.
- What: `monitor` notices (`[MONITOR EVENT|ENDED|EXPIRED|FAILED]`) are sent with the agent, model and variant of the parent's newest messages (`packages/omo-opencode/src/features/monitor/parent-prompt-context.ts:19-39`, `resolveMonitorParentPromptContext`, used by `output-injector.ts` `dispatchBatch`). A delivered prompt or schedule with a one-off override, or an earlier notice stamped with a stale route, sets the route of every later monitor notice, and the notice then re-asserts it on the session. Background-task notices now use the session row's saved agent and model instead (`parent-wake-current-route.ts` `readSessionRoute`/`withSessionRoute`; no route when the row cannot be read).
- Next step: route monitor notices through the same `readSessionRoute`/`withSessionRoute` pair (keep the inherited tools), update the monitor tests that pin the message-derived route, and QA on a real isolated serve that a monitor notice after a session-row switch runs on the row's model.
