# Claude Code transcripts only when a hook can use them

Branch `transcripts-only-for-hooks-v5`, based on `146d7de3e6` (upstream `v5.1.90`).

- OMO persists Claude-compatible conversation entries only when a configured Stop or PostToolUse action can run. Turning `claude_code.hooks` off does not create transcript files or remove existing ones.
- A PostToolUse action can use a temporary snapshot as before, with the persistent transcript as fallback. No temporary snapshot is built if no enabled action matches the current tool.
- Existing persistent transcripts are never removed by this patch, including on startup and when a session is deleted. Recording never adds a wait: each hook instance remembers whether it has a consumer and holds at most 500 entries in arrival order while that is unknown.
- Hook configuration discovery and registration keep their existing working-directory behavior. For example, an OpenCode server started in `/work/A` and serving `/work/B` still looks for local Claude hook settings in `/work/A`, not `/work/B`. This is existing behavior and is outside this patch.
- A Stop or PostToolUse hook added while OpenCode runs gets history from when the new settings are noticed, not from before.
- The legacy Ralph idle check recognizes completed `task`, `background_output`, and `call_omo_agent` output from OpenCode using the same verification text and start-time rule as the transcript reader. Results from `read` or `grep` do not count. The separate non-abort error path keeps the base behavior.
- The tool-result verdict uses stored output, including text appended by PostToolUse; calls that errored or were cut off do not count.
- This branch does not deploy the fix or purge existing files. Running OpenCode processes keep the plugin they loaded until restarted.
