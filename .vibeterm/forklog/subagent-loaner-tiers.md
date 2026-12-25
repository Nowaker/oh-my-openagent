# Subagents run on their parent's loaner tier

- What: a child of a session on `anthropic-prioritized`, `anthropic-unrestricted`, `openai-prioritized` or `openai-unrestricted` runs on the same tier, whichever of the two model families its own model belongs to. Its model, variant and settings stay. It covers `task` (category, agent, `provider`, `items`, foreground, background, monitored unstable agents), `call_omo_agent`, `look_at`, their fallback models, team members, the fallback retry of a background child, and every continuation of an existing child.
- Why: a child's model comes from a pin that names plain `anthropic/` or `openai/`. Under a tier parent it went to plain accounts and parked there, while its parent kept working.
- Where: `shared/provider-inheritance.ts` (the former cybersec inheritance, one rule for all inherited providers), `shared/launch-placement.ts`, `shared/engine-models.ts`, `shared/prompt-origin.ts`, `tools/delegate-task/continuation-tier.ts`.
- Depends on: opencode-tools `4866a4252` and `302f8482e`, which list each model's speed variants under the tiers. Without them `gpt-6-luna-fast` counts as not listed and stays plain.
- Needs the OpenCode fork's branch `one-turn-delegated-work` live first: `33f188efd9` saves the choice of a person who unpauses a continued child onto another model, `7c92c56bb8` and `83e7141747` keep a background continuation from counting as something a person typed.
- Order: opencode-tools has to know the metadata mark `omoInternal` (see below) before or together with the OMO version that carries this change. Its agents-context plugin and `_lib/continuation-authority` otherwise take a background continuation for text somebody typed.

## Rules

- The parent's model is read from the message that makes the call, also for cybersec and restricted parents; if that fails, from the session's history as before.
- A pin that names a tier or any other provider is left alone.
- A model the running engine does not list under the tier stays plain. The log and the start result say so.
- A continued child follows its parent both ways. It stays if the tier of its stored session model differs from the tier of its first message, because then someone else moved it; if its configured pin names its tier; or if its session or first message cannot be read, which the result says.
- Children stored on `anthropic-cybersec`, `anthropic-restricted` or an account-pinned provider never move to a tier. A continuation sends them on their whole stored choice (provider, model and variant, also an explicit `default`), also when OMO last sent them somewhere else or its config names another model.
- A parent that moved to `anthropic-cybersec` or `anthropic-restricted` has left the tier too: a child that only followed it there goes back to plain on its next continuation, so it doesn't keep spending there unseen. It doesn't move on to the parent's provider.

## How a continuation gets its route

The engine runs a prompt whose text carries OMO's internal marker on the profile stored with the session, whatever model the prompt names, and also when it names one in `promptOptions` (`choseProfile` in the engine's `session/prompt.ts` asks for the marker first). So a continued child's prompt carries no marker in its text and names its agent, model and variant in `promptOptions`: the engine runs that one turn on them and stores nothing. The stored model stays the launch's or somebody else's choice, which is what the rule above compares.

- This covers `task` in the foreground and background, a continued `call_omo_agent` session, and the runtime fallback's retry of any prompt OMO gave a child. Before, a background continuation and the retry of a marked prompt ran on the stored model.
- A launch keeps its marker and names no one-turn route, because the engine gives a new session its agent and model from it. Notices keep the marker and run on the stored profile.
- A background continuation is still OMO's own prompt for OMO's hooks: the mark moved to the part's metadata (`omoInternal`), which `isInternalInitiatorPart` reads beside the text marker.
- Only an engine that takes prompt origins gets any of this. Stock opencode gets the prompts it got before.

## Known limits

- Someone who puts a child back on its first tier leaves no trace, so the next continuation moves it with its parent. An unpause that rewrites the child's first message leaves none either.
- A prompt with a model of its own counts as a deliberate choice, whoever sent it.
- A forked child's first message is the first of the conversation it copied. If that conversation changed tier before the fork, the child counts as moved by someone else and stays.
- Notice gap, both directions: a Vibeterm notice or a prompt without a model runs on the model stored with the session, which a continuation does not change. After a continuation moved the child, such a notice still runs one turn where the child was before: on a tier its parent has left, or on plain accounts, where it can park, although its parent is on a tier. The next continuation puts it right. Closing it needs a change in the engine (own follow-up).
- The runtime fallback and the fallback retry of a background child use the last model list the process got from the engine. Before the first one the runtime fallback keeps its fallbacks plain, and the background retry trusts the entries that were placed at launch.
- `plugin/event-model-fallback-state.ts` (`model_fallback`, off by default) names the model that just failed in its "continue", and `chat.message` skips the hook that would put the fallback there since upstream's `c580b8f2ce`, so it only tries the failed model again. Found by reading; not changed here.
- `hooks/runtime-fallback/auto-retry-metadata.ts`: a retry of an input that is no longer the latest user message carries no prompt origin, so an unpause of it onto another model is not saved for the child (P3, not changed).
- A team member is placed when the team is created. It does not follow a lead that changes tier later.
- The recovery record now holds a child's fallbacks. An OMO from before this change refuses a record that has them, so a tab that still runs one cannot take over such a child.

## To count moves off a tier

`[loaner-tier] continued child moved off a loaner tier` in the OMO log, with the child session and both providers.
