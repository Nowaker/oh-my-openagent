# Notices about background work: a short head, the output below

**Going back to `974c66e3e8`** (the version before this one, or an older one that contains `b10e387019`). Do these in order, on each machine:

1. Let background commands end, and let the results of subagents and monitors arrive. The old version reports every command that still runs as lost, although it goes on. It also skips the record of a subagent whose result a person switched in the list of background items, so that result never arrives.
2. Close or restart every tab onto the old version.
3. Take the field `fallbackChain` out of the subagents' records. The old version refuses a record that has it, and `task(task_id)` can then not continue that subagent, also when it finished long ago. Nothing is lost for it: it never stored these fallback models.

       cd ~/.local/share/omo/background-owners && grep -l '"fallbackChain"' *.json | while read -r f; do jq -c 'del(.fallbackChain)' "$f" > "$f.new" && chmod 600 "$f.new" && mv "$f.new" "$f"; done

Notices already in the history stay readable: `974c66e3e8` knows this form, it only doesn't write it. Checked on 2027-01-02 by reading new records with the old code, before and after step 3.

- By [`ses_d4db25453ffeQLQKp15dE0RNTM`](https://portal.vibeterm.mini.ts.nowaker.net/session/ses_d4db25453ffeQLQKp15dE0RNTM), branch `notice-format`. Damian asked on 2026-12-26 for something "more human readable and less token heavy" than nested tags, bracketed lines and hidden comments: "maybe vt meta which is a nice yaml, and output can be on the bottom?"
- `packages/utils/src/background-notice.ts` writes and reads the form: one `[vibeterm_metadata]` block of plain YAML on the first line, then `---`, then what the program or subagent wrote. Vibeterm writes the same form for commands (`_lib/background-notice` in opencode-tools). Change both together.
- Between processes a notice is one string, the whole of it. What is sent leaves out `run:` and `all_done:`; the whole head goes into the part's `metadata.backgroundNotice`, with `noReply` where no reply is wanted. `noticeOfPart` puts text and head together again, so the receipt key (`omoParentWake`, a hash of the whole notice) still finds a notice in the history.
- That a part is a notice is read from its metadata, never from its text: a person can paste one, and a program can print one. Tags in values and output are broken with a backslash, and so are lines in a group member's result that look like the line above a member.
- The old form is still read everywhere, because stored notices keep it. The hidden recovery receipts (`recoveryPointerText`, `KEYED_FALLBACK_POINTER`) are still written in it: they are never shown, OpenCode and Portal match their exact text, and changing it loses old admissions.
- A retry on a fallback model sends `backgroundNotice` along (`last-user-retry-parts.ts`, `auto-retry-metadata.ts`); without it the notice would come back as a prompt.

Order: OpenCode, Vibeterm and Portal have to read the form before an OMO that writes it is installed. An OpenCode that doesn't takes the notice's agent and model for the session's choice.

Merged on 2027-01-01 with changes written against the old form (by [`ses_d66e99fd0ffe66DO4aM1bhMGhJ`](https://portal.vibeterm.m1pro.ts.nowaker.net/session/ses_d66e99fd0ffe66DO4aM1bhMGhJ)):

- `still_running` counts the parent's other tasks at work or queued, `still_open` names those not confirmed to be working.
- A monitor that a person stopped has the status "stopped by the user". A command whose record cannot be read has "not known", and no call to run it again.
- A notice that was sent again and is still owed at the next restart is taken apart, so the "sent again" head stands once, also around one in the old form.
- The list of background items finds the message that holds a result or a monitor's end through the part's metadata, no longer by tags in the text.
- A task a person stopped says "do not start it again unless the user asks for it", and a group asks for a decision only about its other failures. Before, the notice advised to decide about a retry, right after the person had decided.
- Every task a person stopped has the status "cancelled", agreed with coordinator [`ses_d63d4bd4cffe1wuhnRs1HsBQAu`](https://portal.vibeterm.mini.ts.nowaker.net/session/ses_d63d4bd4cffe1wuhnRs1HsBQAu), built by [`ses_d5c9230c6ffex3nvkIMjBWedmH`](https://portal.vibeterm.mini.ts.nowaker.net/session/ses_d5c9230c6ffex3nvkIMjBWedmH) (branch `person-stop-reads-cancelled-0112`). Before, it was "completed" when OpenCode ended the child's turn and "cancelled" only when OMO had to end it, so the same press gave either. The notice, the list of background items, `background_output` and the record agree now, and the text the child had written stays readable. It is no failure: it starts a turn only where an answer would. A rejected permission or a dismissed question stays "completed" with `ended_early`, because the person stopped no task there. A fork or a `look_at` child stopped before it wrote anything is "cancelled" too, no longer "failed".

Known, and right as it is: when a person stops the last running subagent, a finished sibling's result can lie unread until the next prompt. The stop starts no turn, because the person knows of it.

Left for the next version: after a restart a monitor's last output always starts a turn, also when a person had queued its events. `queueSessionNotice` in `running-jobs/wiring.ts` can't tell, because the job's record doesn't carry the choice.
