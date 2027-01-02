# Subagents run on their parent's loaner tier

- What: a child of a session on `anthropic-prioritized`, `anthropic-unrestricted`, `openai-prioritized` or `openai-unrestricted` runs on the same tier, whichever of the two model families its own model belongs to. Its model, variant and settings stay. It covers `task` (category, agent, `provider`, `items`, foreground, background, monitored unstable agents), `call_omo_agent`, `look_at`, their fallback models, team members, the fallback retry of a background child, and every continuation of an existing child.
- Why: a child's model comes from a pin that names plain `anthropic/` or `openai/`. Under a tier parent it went to plain accounts and parked there, while its parent kept working.
- Where: `shared/provider-inheritance.ts` (the former cybersec inheritance, one rule for all inherited providers), `shared/launch-placement.ts`, `shared/engine-models.ts`, `shared/prompt-origin.ts`, `tools/delegate-task/continuation-tier.ts`.
- Depends on: opencode-tools `4866a4252` and `302f8482e`, which list each model's speed variants under the tiers. Without them `gpt-6-luna-fast` counts as not listed and stays plain.
- Needs the OpenCode fork's branch `one-turn-delegated-work-0102` live first: `09763b4713` saves the choice of a person who unpauses a continued child onto another model, `327ee6300b` and `4edceaa57b` keep a background continuation from counting as something a person typed.
- Order: opencode-tools has to know the metadata mark `omoInternal` (see below) before or together with the OMO version that carries this change. Its agents-context plugin and `_lib/continuation-authority` otherwise take a background continuation for text somebody typed.

## Rules

- The parent's model is read from the message that makes the call, also for cybersec and restricted parents; if that fails, from the session's history as before.
- A pin that names a tier or any other provider is left alone.
- A subtask on a model a person picked for its category or agent stays on the provider they picked, at its launch and on every continuation, whatever its parent runs on. The child itself follows the parent once it runs on another model than the pick; a model a person moved it to since counts like any stored one. While the record of the pick cannot be read, the child stays where it is and the result says so. A cybersec or restricted parent takes no picks at all.
- Nobody picks fallbacks, so they follow the parent's tier in every case, on and off it, also where the child itself stays. Each entry that followed remembers it (`inheritedTier`), which tells it from one whose tier somebody configured: that one is left alone. The runtime fallback goes by the parent's tier too.
- What the parent runs on is looked up when a fallback is needed, not kept from the launch (`getCurrentModel` in `shared/session-model-state.ts`): the model of its running or last step, or of a prompt that came in after that step ended. The step counts because the engine can switch a session's provider on its own while its prompt still names the old one. A prompt that waits for the running step changes nothing yet. `plugin/event.ts` records it before it awaits any hook, so an older event that is held up can't overwrite a newer step. A parent nobody knows anything about, as after a restart until it runs again, counts as plain: tiers its children's fallbacks only followed come off, configured ones stay.
- Nothing reaches an unrestricted tier unless a person picked or configured it or the parent runs on it now. The exceptions, accepted on Dec 30:
  - a child whose session, first message or pick record cannot be read stays where it is, and so does one whose parent's model cannot be read. The result says so; its fallbacks don't stay;
  - a notice runs one turn on the model stored with the session (see the notice gap below);
  - a child whose turn already runs finishes it where it was put, also when its parent leaves the tier meanwhile;
- A child that waits for a slot is placed again when it gets one, if its parent runs on another provider by then (`features/background-agent/waiting-child-placement.ts`): a new child, a fallback retry and a queued continuation alike, off a tier and onto one, with its fallbacks. `followedFrom` in its launch names the provider it had before it followed its parent, so a model somebody picked or configured stays. Its new provider has its own slots: the child gives the old one back and waits there, and the question is asked again at that one. A queued continuation is placed from where the child last ran (`lastRoute` on its task), also after one that was cancelled or failed before it started. If it can't be placed or stored then, its parent gets a failure notice, and the prompt was not sent. The start result is out by then, so what it would say, such as "stays on" or "is not listed", stands only in the log. Two cases, confirmed on Jan 1:
  - a model a person picked stays with the child, also when the parent moves to cybersec or restricted accounts meanwhile, though a child launched under such a parent takes no pick;
  - a child without a model of its own stays on the plain provider of the engine's default while it waits, also when its parent moves onto a tier. Towards plain is the right side to err on.
- A continued child keeps the model and effort of its last turn, also one of `call_omo_agent`; this rule decides only its provider.
- A model the running engine does not list under the tier stays plain. The log and the start result say so.
- A continued child follows its parent both ways. It stays if the tier of its stored session model differs from the tier of its first message, because then someone else moved it; if its configured pin names its tier; or if its session or first message cannot be read, which the result says.
- Children stored on `anthropic-cybersec`, `anthropic-restricted` or an account-pinned provider never move to a tier. A continuation sends them on their whole stored choice (provider, model and variant, also an explicit `default`), also when OMO last sent them somewhere else or its config names another model.
- A parent that moved to `anthropic-cybersec` or `anthropic-restricted` has left the tier too: a child that only followed it there goes back to plain on its next continuation, so it doesn't keep spending there unseen. It doesn't move on to the parent's provider.

## How a continuation gets its route

The engine runs a prompt whose text carries OMO's internal marker on the profile stored with the session, whatever model the prompt names, and also when it names one in `promptOptions` (`choseProfile` in the engine's `session/prompt.ts` asks for the marker first). So a continued child's prompt carries no marker in its text and names its agent, model and variant in `promptOptions`: the engine runs that one turn on them and stores nothing. The stored model stays the launch's or somebody else's choice, which is what the rule above compares.

- This covers `task` in the foreground and background, a continued `call_omo_agent` session, and the runtime fallback's retry of any prompt OMO gave a child. Before, a background continuation and the retry of a marked prompt ran on the stored model.
- A launch keeps its marker and names no one-turn route, because the engine gives a new session its agent and model from it. Notices keep the marker and run on the stored profile.
- `call_omo_agent` marks its prompts as OMO's own as well; before, a program's text counted as a person's.
- A background continuation is still OMO's own prompt for OMO's hooks: the mark moved to the part's metadata (`omoInternal`), which `isInternalTextPart` reads beside the text marker.
- Only an engine that takes prompt origins gets any of this. Stock opencode gets the prompts it got before.

## Known limits

- Where a child last ran is kept in memory while a queued continuation that was cancelled or failed has not been followed by another run. After a restart, or about 10 minutes after the task ended, when it is cleaned up, the next continuation goes from the route its record names. If the child's session can't be read at that moment, it can stay on a tier that only its parent's earlier model had put it on. Accepted on Jan 2: a field in the record would make an older OMO refuse it.
- Someone who puts a child back on its first tier leaves no trace, so the next continuation moves it with its parent. An unpause that rewrites the child's first message leaves none either.
- A prompt with a model of its own counts as a deliberate choice, whoever sent it.
- A background continuation is machine input for the engine. When a person's own prompt waits in the child at the same time, that prompt goes first and the continuation is answered with it, on the person's agent and model instead of its own route (found in the review of the fork's `32662804d5`).
- While the engine's model catalog cannot be read, a continued child still leaves a tier with its parent but doesn't follow it onto one, and a `call_omo_agent` session has no fallbacks for that turn.
- A forked child's first message is the first of the conversation it copied. If that conversation changed tier before the fork, the child counts as moved by someone else and stays.
- Notice gap, both directions: a Vibeterm notice or a prompt without a model runs on the model stored with the session, which a continuation does not change. After a continuation moved the child, such a notice still runs one turn where the child was before: on a tier its parent has left, or on plain accounts, where it can park, although its parent is on a tier. The next continuation puts it right. Closing it needs a change in the engine (own follow-up).
- The runtime fallback and the fallback retry of a background child use the last model list the process got from the engine. Before the first one the runtime fallback keeps its fallbacks plain, and the background retry trusts the entries that were placed at launch.
- `plugin/event-model-fallback-state.ts` (`model_fallback`, off by default) names the model that just failed in its "continue", and `chat.message` skips the hook that would put the fallback there since upstream's `c580b8f2ce`, so it only tries the failed model again. Found by reading; not changed here.
- `hooks/runtime-fallback/auto-retry-metadata.ts`: a retry of an input that is no longer the latest user message carries no prompt origin, so an unpause of it onto another model is not saved for the child (P3, not changed).
- A team member is placed when the team is created. It does not follow a lead that changes tier later; its fallbacks do.
- A fallback placed on `anthropic-cybersec` or `anthropic-restricted` at launch carries no mark, so a retry can still use it after the parent has left (older than this rule, own follow-up).
- The recovery record now holds a child's fallbacks. An OMO from before this change refuses a record that has them, so a tab that still runs one cannot take over such a child.

## When the tier has no account left

Measured on 2027-01-01 in an isolated OpenCode (`fc47228218`) with a scripted Meridian, while the parent stays on the tier. No case loops, and no request goes to plain accounts.

- **Meridian is sure that the tier is empty** (503 with `tier_empty`): OpenCode parks the child after that one request, also a foreground child and one that has fallbacks. A background child's parent is told. Once the park is lifted the same step goes out again, and the parent gets the answer. This also holds when OpenCode is killed while the child is parked.
- **An account's limit first, the empty tier after it** (429 or an unconfirmed 503, then `tier_empty`): the child parks at the first confirmed answer, here on its third request.
- **Meridian never confirms it** (503 without `tier_empty`, as with a reading that is too old, or a 429 that stays). Without a fallback OpenCode sends the step 6 times in about 70 seconds and gives up. The task ends as an error: its parent is told within about two minutes and can continue the same child with `task_id` once the tier has an account. With a fallback on the same tier the child goes there: after those 6 requests when the error's words say nothing about a limit, as Meridian's 503, and at the first refusal when they do ("Rate limit exceeded"), as OMO did before. A foreground child goes by the status code too, unless `runtime_fallback` is on: that goes by it as well and sends the child on in its own session, so a second one would run the work twice. By its words an error can still do that (older than this, own follow-up). If the fallbacks fail too, it ends as above, in about three minutes with one fallback.
- **Decided on 2027-01-01** (forks coordinator): that last case stays an error and does not park. A park is lifted only on a fresh reading, so it could last as long as the readings are missing. Look at it again only after measuring how often it happens.

How long those 6 requests take: the waits between them are about 2, 4, 8, 16 and 32 seconds, 62 to 77 seconds in all (measured 65 to 74). Not in these cases:

- "No routable ... account" on a tier: OpenCode doesn't send the step again, because Meridian has tried every account, and doesn't park it on a tier either. The child moves at the first such answer.
- A longer `retry-after` is waited for instead, at most 5 minutes each time. That limit isn't in the fork's `retry.ts`: its `.vibeterm/build.sh` adds it to every build from opencode-tools' `docs/opencode-patches/retry-header-delay-cap.patch` (`RETRY_MAX_HEADER_DELAY`). OpenCode built without that patch waits as long as the header says.

**A failed compaction summary never moves a child.** Its error comes as `session.error` and on an assistant message like a step's, with `tier_empty` at its first request, because OpenCode neither repeats nor parks a summary then. But what the child wrote before it is its result, and OpenCode goes on with an unfinished turn without the compaction. `openSummaries` in the background manager tells the two apart, for the code and for words that name a limit alike. The next step's own failure moves the child again, and so does another error that comes after the summary's and before that step. With `runtime_fallback` on, a child's error is left to that first, also when `message.updated` brings it.

The move to the fallback needs `extractErrorStatusCode` to read the status from the data of OpenCode's error. Meridian's text for a tier without an account names no reason to retry, so without the code the child failed although it had a fallback.

## Tests in an isolated OpenCode

- Keep the sandbox outside the home folder, for example in `/dev/shm`. OMO looks for project config in every parent folder, so a sandbox below the home folder reads the machine's real `~/.omo/omo.jsonc`, and its agents run on the models named there.
- OpenCode believes `tier_empty` only from the address it trusts. The provider needs the path `/loaner-tiers/v1/v1` and the header `x-meridian-loaner-tier`, and `VIBETERM_AUTO_SWITCH_POLICY_MODULE` has to name a module whose `readAutoSwitchMeridianTrust` returns the server's address. Otherwise the same answer counts as an ordinary 503.

## To count moves off a tier

`[loaner-tier] continued child moved off a loaner tier` in the OMO log, with the child session and both providers.
