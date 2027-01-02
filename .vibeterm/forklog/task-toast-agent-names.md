# The pop-up with the running tasks says where it names an agent

By [`ses_d68025cadffeGgP6I9MAZi391s`](https://portal.vibeterm.mini.ts.nowaker.net/session/ses_d68025cadffeGgP6I9MAZi391s), branch `toast-agent-parts-2`.

OpenCode's `agent_display.notices` shortens or hides agent names in notices. The pop-up of `TaskToastManager` was plain text, so the setting had no effect there. It now also sends its message in pieces (`parts`), with each agent apart from the text around it. `message` is built from the same pieces and reads as before, for an OpenCode without this support.

Checked with the real manager in a running OpenCode: full, shortened and hidden names, `agent/category`, two agents that shorten alike, and vt-2476, which ignores `parts`.
