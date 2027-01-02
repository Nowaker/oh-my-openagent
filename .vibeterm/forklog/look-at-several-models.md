# look_at asks several models at once

Branch `look-at-several-models-0109`. Two models look at the same pictures, so that what one of them misses is still seen; where their reports differ, the one with more faults counts as true.

**Going back to an OMO from before this** needs no cleaning up. The run record of a look has the field `analysis`, which the older version doesn't know. Checked on 2027-01-02 by reading new records with the code of `88213d694a`: it skips them, leaves the files as they are, and reports every other run as usual. So the only loss is the notice of a group whose process ended before it was delivered: nobody reports it until a version with this change opens that session again, which then sends the one notice. Let running looks end first (three minutes at most by default). Calls with one model write no record, and the older version ignores the setting `look_at`.

## Rules

- `models` takes providers (their `multimodal-looker` pin in `provider_models`) and exact `provider/model` names, also with an effort (`openai/gpt-6.2-sol high`). One entry waits in the call as before. Several run as one background group of the `task` tool's kind.
- A named model is never replaced. An entry that is unknown, not offered here or unable to read the file type is left out with its reason, and the others look; when none is left, the call fails at once and names them all. With one left, the caller waits for it. When the engine's list cannot be read, the call goes ahead and the model's own error tells. OMO's fallbacks and overrides leave such a child alone (`ProviderPinRegistry`), and so does the retry with a model the engine suggests.
- An exact `provider/model` runs on that provider as written, also under a caller on a loaner tier or a cybersec or restricted route, where it can park on its own. A provider's pin follows the caller's route like every other child. The same model named twice looks once if both end up on the same provider.
- A look that waits for its turn is placed when it starts, like every waiting child (`waiting-child-placement.ts`): a provider's own model that followed the caller onto a loaner tier leaves it again when the caller has left, and the notice then names the model that answered beside the one that was asked. An exact `provider/model` stays where the call put it (`keepModel`). It is not marked as picked, because that would also hold a later continuation there: a look continued with `task_id` follows its caller like any other child.
- Each report stands under the model its own message names. When that is another one than was asked, `asked:` stands beside it; with one model, a line below the answer says so.
- The notice has the head field `answered: 1 of 2 models`, `not_asked` with the entries that could not be asked, and every report whole, without the 6,000 characters other subagents get. A model that ends without any text counts as failed, with "no report".
- Looks are launched with `wake: "each"`, so the group's one notice starts a turn also while other subtasks run. After a person's Stop it follows the rules of every background result: one that was there before the Stop is stored without a turn, one that comes later starts one. A call stopped before it returned stops its looks.
- A look has slots of its own (`look_at:<model>`), because one-model calls take none: it must not wait behind subtasks that hold their model's slots for hours. Its time limit counts from the call, so the notice comes also when a look still waits for its turn or never gets a session. The same holds for a model that looks alone in the call: nothing is sent to it once the time is up.
- A pause of a look is not announced. It ends at its time limit, and the reason names the pause.
- After a restart the looks of a group come as one notice (`mergeAnalysisNotices`). A look is never adopted: whoever held it to its time limit is gone, so it is stopped and reported as interrupted beside the finished reports. That also happens to one that had finished in the moment before the crash, as with every subagent: the entry names its session, where the report can be read.
- Nothing is promised for a group whose process ended and whose session then moves to another machine or is opened by an older OMO before the notice came.
- The files are read once, at the call, and sent as data, so every model sees the same bytes, also after waiting for a slot.
- `look_at.default_models` applies to calls that name neither `models` nor `provider`. A model a person picked for `multimodal-looker` in the session's menu goes before it. `both_providers` leaves out a provider that has no pin or cannot read the file, and says so.
- `look_at.project_defaults` gives single projects another default, as rows of `path` and `default_models` in the user's config. A project is what it is for Vibeterm's `spawn.projectDefaults`: where the session runs, not where its work is, with a worktree counted as its main checkout. Unlike a row there, one here also holds for the folders below it. OMO's own project file (`.omo/omo.jsonc`) also works, but it has to lie in the project, and a worktree elsewhere doesn't see it.

## The time limit

`look_at.timeout_seconds` is 180 by default. Of 274 `look_at` sessions from 2026-11-18 to 2027-01-02 (all our machines), half answered within 15 s of the call, 90% within 46 s, and the slowest healthy one took 122 s. The two models pinned now took at most 47 s. Only four took longer: two stalled requests (418 and 422 s) and two calls that waited over an hour for an account. 60 is the least, because a model that refuses for good is only known to have failed after about 30 s (`MIN_ERRORED_IDLE_POLLS`); below that it would be reported as timed out, without its reason.

It also limits a call with one model, which could take 240 s before and left a hung child running.

## What the models see

The tool's text said "NEVER use for visual precision". Measured on 2027-01-02 with ten made-up page screenshots (900x640, 13 faults on eight pages, two pages without any), each looked at once by each pinned model, with a goal that says what the page should have:

| | gpt-6.2-sol medium | claude-opus-5-6 high |
| --- | --- | --- |
| Faults found | 13 of 13 | 13 of 13 |
| Faults invented | 0 | 0 |
| Said "No faults" on the two right pages | 2 of 2 | 2 of 2 |

The faults: a column shifted by 28 and by 8 px, a clipped number and a clipped heading, a green and a slightly paler blue button, two missing buttons, a card over its neighbour, a footer over the last row, a gap of 28 instead of 16 px, one cell in 12 instead of 14 px, one greyed row. Opus alone also found shifts of 4 and 2 px, a gap of 19 instead of 16 px and one cell in 13 px, and on a 1440x4200 page all four faults among 85 rows. There it gave the shift as 4 px instead of 8, because it sees large pictures scaled down. So sizes in a report are estimates, and the text says that now.

With a goal that only asks for every fault and doesn't say what the page should have, Opus found 12 of the 13 on the same ten pages and invented none. It saw the greyed row too, but took it for deliberate styling, because that customer's status is "Cancelled". GPT was not asked that way on these pages.

Then six screenshots of real pages (1280x800 to 1440x900, from test copies of our own sites), five with one known fault each and one without:

| Known fault | Not told: GPT, Claude | Claude told | Claude with the right picture |
| --- | --- | --- | --- |
| Broken calendar icon | found, found | found | found |
| Menu entry cut off | found, found | found | found |
| Order rows visible through the menu bar | missed, missed (saw the row, not why) | found | found |
| Footer missing | missed, missed | found | found |
| Cover photo missing | missed, named as possible | found | no picture to compare |

"Not told" asked only for every fault. "Told" named in one sentence what the page has, as somebody who knows it would, and not the fault. With it Claude said "No faults" on the right page, where both models had listed about ten small things without it. GPT was asked once per picture, always the first way. So what is there and broken is found either way; what is absent only when the goal or a second picture says that it belongs there. The session that sent the pictures had learned the same from about 140 calls of its own, and that a cut-out enlarged three times settles nearly every disagreement.

The two models never contradicted each other on a known fault, so the rule for that case was not put to the test. GPT below 8 px, on large pictures and with the right picture beside it was not measured.

## Seen in an isolated OpenCode

Real providers once (the ten pages above, 20 looks), then Claude with a server that never answers and one that refuses: one notice with the reasons after the time limit; a tab killed with a finished and a hanging look, and one ended normally with two running, each opened again: one notice, and none after another restart; Esc in the parent while a group ran; both other settings, changed while the tab stayed open.
