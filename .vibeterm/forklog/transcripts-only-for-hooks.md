# Claude Code transcripts only when a hook can use them

Branch `transcripts-only-for-hooks`, based on `146d7de3e6` (upstream `v5.1.90`).

- OMO persists Claude-compatible conversation entries only when a configured Stop or PostToolUse action can run. Turning `claude_code.hooks` off does not create transcript files or remove existing ones.
- A PostToolUse action can use a temporary snapshot as before, with the persistent transcript as fallback. No temporary snapshot is built if no enabled action matches the current tool.
- With an enabled consumer, startup expires session transcript files after seven days without modification, and deleting a session removes its transcript. OpenCode's own database is not changed by this retention policy.
- The legacy Ralph loop recognizes completed OpenCode tool output without a transcript. The Oracle-only `VERIFIED` rule still applies; ordinary tool output containing `DONE` does not complete the loop.
- This branch does not deploy the fix or purge existing files. Running OpenCode processes keep the plugin they loaded until restarted.
