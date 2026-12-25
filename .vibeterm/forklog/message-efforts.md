# Efforts OMO sets on a message

What the `chat.message` hooks do to the model and effort of a prompt, and what they knowingly leave. Branch `fix/chat-message-variant-2`, by [`ses_d66e99fd0ffe66DO4aM1bhMGhJ`](https://portal.vibeterm.m1pro.ts.nowaker.net/session/ses_d66e99fd0ffe66DO4aM1bhMGhJ), 2026-12-25.

## Rules

- OpenCode reads a message's effort from `message.model.variant` only. A hook sets it there, before OpenCode stores the message; nothing is written to the database afterwards.
- Only words a person typed ask for a mode (`typedPromptText`). A mode that goes on keeps its guidance on every message, but its model and effort apply only to messages a person typed.
- In ultrawork mode an effort the person picked for the message is never lowered. Typing the keyword may raise it; while the mode goes on it stays as picked. The order is `REASONING_LEVELS` in `packages/model-core/src/reasoning-level.ts`; a pick that can't be compared stays. A configured model that can't run at least at the pick isn't used for that message.
- An effort is checked against OpenCode's catalog for exactly that provider and model, tier providers included (`readOfferedVariants`). The catalog is read once a minute at most, with a deadline of 2 s. When it can't be read, ultrawork sets no effort; the model fallback and Sisyphus' default on GPT set theirs anyway, since OpenCode sends nothing for an effort a model doesn't offer.

## Known limits

- Words from an expanded slash command count as typed: OpenCode sends the template and the person's text as one part.
- The effort and model of ultrawork stay on the session after the mode ends, because OpenCode keeps a message's model and effort as the session's own. Its one-turn marker (`promptOptions`) is no way out: it skips the whole profile, so a model the person picked with the same prompt would be lost, and it reaches the auto-switch. Decided by the forks coordinator; none of our machines configures a model for ultrawork.
- Automation that sends a prompt without Vibeterm's record or block counts as a person.
- A text file attached without any words doesn't replay the mode: OpenCode expands it into synthetic text, and OMO skips the message.
- "Default" in the TUI is the same as picking nothing, so Sisyphus on GPT then gets its default effort.
- `reasoning: "off"` on a fallback model of the main session isn't applied when the model has no such variant: a message can only carry a variant.
- The team status is added to the request, not to the stored message (`team-mode-status-injector`), so a turn in which it appears or changes sends a different prefix and may miss the prompt cache.
