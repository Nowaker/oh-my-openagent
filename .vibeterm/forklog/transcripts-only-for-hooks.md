# Claude Code transcripts only when a hook can use them

Branch `transcripts-only-for-hooks`, based on `146d7de3e6` (upstream `v5.1.90`).

- OMO persists Claude-compatible conversation entries only when a configured Stop or PostToolUse action can run. Turning `claude_code.hooks` off does not create transcript files or remove existing ones.
- A PostToolUse action can use a temporary snapshot as before, with the persistent transcript as fallback. No temporary snapshot is built if no enabled action matches the current tool.
- Existing persistent transcripts are never removed by this patch, including on startup and when a session is deleted. The tool handlers preserve entry order even when their configuration reads finish out of order.
- The legacy Ralph loop recognizes completed OpenCode tool output without a transcript. The Oracle-only `VERIFIED` rule still applies; ordinary tool output containing `DONE` does not complete the loop. Recovering an untracked verification child also requires corroborated task output and a current Oracle child of the parent session.
- This branch does not deploy the fix or purge existing files. Running OpenCode processes keep the plugin they loaded until restarted.
