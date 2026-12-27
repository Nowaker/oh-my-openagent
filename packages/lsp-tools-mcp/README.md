# lsp-tools-mcp

[![ci](https://github.com/code-yeongyu/lsp-tools-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/code-yeongyu/lsp-tools-mcp/actions/workflows/ci.yml) [![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Standalone Language Server Protocol tools exposed as a stdio MCP server.

## Used By

This package is the upstream source of truth for downstream plugins. In `oh-my-openagent`, it is vendored in-tree under `packages/lsp-tools-mcp/` so CI and release jobs do not need extra checkout initialization:

| Project | Path | Role |
|---------|------|------|
| **[codex-lsp](https://github.com/code-yeongyu/codex-lsp)** | `packages/lsp-tools-mcp/` | Codex plugin that ships these LSP MCP tools plus a Codex-specific PostToolUse diagnostics hook. |
| **[oh-my-openagent](https://github.com/code-yeongyu/oh-my-openagent)** (a.k.a. `oh-my-opencode`) | `packages/lsp-tools-mcp/` | OpenCode plugin that registers this server as a built-in Tier-1 stdio MCP and starts the shared OMO daemon through the `@code-yeongyu/lsp-daemon` proxy. Exposes `lsp_diagnostics`, `lsp_goto_definition`, `lsp_find_references`, `lsp_symbols`, `lsp_prepare_rename`, `lsp_rename`, `lsp_status`, and `lsp_install_decision` to all agents. |

If you fix or extend the LSP runtime here, downstreams should sync the vendored package source rather than carrying divergent forks.

## Quick Start

```bash
npm install
npm run check
npm test
npm run build
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | node dist/cli.js mcp
```

## MCP Tools

This server exposes the following tools:

- `lsp.status`
- `lsp.diagnostics`
- `lsp.goto_definition`
- `lsp.find_references`
- `lsp.symbols`
- `lsp.prepare_rename`
- `lsp.rename`
- `lsp.install_decision`

Tool aliases are also available for compatibility:

- `lsp_status`
- `lsp_diagnostics`
- `lsp_goto_definition`
- `lsp_find_references`
- `lsp_symbols`
- `lsp_prepare_rename`
- `lsp_rename`
- `lsp_install_decision`

When an MCP host registers this server under the name `lsp` (the default in both downstreams), the tools are exposed to agents as `lsp_status`, `lsp_diagnostics`, and so on, matching the alias names above.

## Configuration

Standalone MCP hosts translate these environment variables into the typed request context sent to the shared OMO daemon:

- `LSP_TOOLS_MCP_PROJECT_CONFIG`: delimiter-separated project config paths. Relative entries are resolved inside the canonical request cwd.
- `LSP_TOOLS_MCP_USER_CONFIG`: user-level config path. Relative entries are resolved inside the user's home directory.
- `LSP_TOOLS_MCP_INSTALL_DECISIONS`: install-decision cache path. Relative entries are resolved inside the user's home directory.

When an MCP host omits the variables, the standalone default remains the Codex-compatible fallback. OpenCode sets all three variables explicitly:

- Project paths, in order: `<cwd>/.opencode/lsp.json`, `<cwd>/.omo/lsp.json`, `<cwd>/.omo/lsp-client.json`
- User config: `<opencode config dir>/lsp.json`
- Install decisions: `<opencode config dir>/lsp-install-decisions.json`

The shared daemon runtime itself is configured only through `OMO_LSP_DAEMON_DIR`, or the paired `OMO_LSP_DAEMON_CLI` plus `OMO_LSP_DAEMON_VERSION` override. OpenCode source mode uses the paired override to run `packages/lsp-daemon/src/cli.ts` with Bun; dist mode resolves the daemon package `./cli` export.

`OMO_LSP_DAEMON_MEMORY_CHECK_COMMAND` (optional) names one executable that decides whether there is memory for a new process. The daemon reads it when it starts, so a changed value applies from its next start.

- It is asked before a language server starts and before `bun check`, for a directory or for single files, with the workspace root and then the command about to start as arguments, for example `<executable> /project /project/node_modules/.bin/tsc --lsp --stdio`.
- Exit code 75 with a reason on stdout refuses the start: diagnostics answer `Not confirmed clean: <reason>`, other tools fail with the reason. Any other exit code, no reason, more than 4 KB of output, no answer within 10 seconds, or a missing executable allows it. One that is too slow or too talkative is ended together with everything it started.
- When a directory's files need several servers and only some may start, the files of the others are listed as `Not checked: <n> files, <reason>`. They count neither as clean nor as files with errors.
- A server that is already running keeps answering and is not asked about.
- When a language server is refused, the daemon first ends its own servers of other workspace roots that have no request running and were not used for 2 minutes, and asks once more. The start stays refused if that was not enough. The daemon's log has one line per server, `[lsp] sent SIGKILL to the idle server <id> of <root> (pid <pid>, <n> MB when last looked at) to make room for <id> of <root>`, or `kept the idle server ...` with the reason when it was needed again or the time was over. A refused `bun check` ends nothing.
- A server ended this way gets one SIGKILL together with its helper processes, and only while the daemon has not reaped it, so its process group can be nobody else's. Under Bun and on Windows the daemon cannot know that and ends no server for memory. It ends only servers that leave nothing half-written on disk: TypeScript 7's own, `typescript-language-server` and `pyright`, each from its npm package and started by default. One with a command, environment or options of your own stays, and so does one behind a script that hides what it starts.
- Once a minute, while the daemon has a server it could end this way, it runs the executable with `--shortage` as its only argument. Exit code 75 with a reason on stdout ends one such server, the largest, whatever workspace it is for; every other answer ends none.
- Starts that need the check are decided one after the other, each within 12 seconds of its call; later it is refused. A server that is already running answers without waiting for any of that.

TypeScript servers download no types of their own accord: automatic type acquisition is off for typescript-language-server and for TypeScript 7's own server, unless a config file changes how the server is started.

TypeScript 7's own server is started with `GOMEMLIMIT=3GiB`, unless the daemon's environment already has a `GOMEMLIMIT` or a config file changes how the server is started. Measured on a project that takes 2.9 GB just to load, on Linux:

| `GOMEMLIMIT` | Peak after edits | After 2 minutes idle | Checking 5 files again after an edit |
| --- | --- | --- | --- |
| none | 4.6-5.6 GB | 3.9-5.6 GB | 3.5-7.8 s, one file up to 2.7 s |
| `3GiB` | 3.8-3.9 GB | 3.0 GB | 12-17 s, one file up to 6.5 s |

It is a target and not a cap, so the server can take more for a while. A project that needs more than 3 GB just to load gets slower still: set a higher `GOMEMLIMIT` for it, in the daemon's environment or as `env` of the `typescript` server in a config file. With a config file the server also loses the other defaults, so it may download missing types again and is never ended for lack of memory.

In a Bun project, diagnostics on a single `.ts`, `.tsx`, `.mts` or `.cts` file come from `bun check` and start no language server:

- One run at a time per daemon. Calls that arrive during a run go into the next one together, project by project.
- It is always Bun's own type checker (`--no-script`), and it checks the file even where the configuration sets `noCheck` or, for a declaration file, `skipLibCheck`.
- A run is ended after 12 seconds and a call answered after 20 at the latest. Whatever runs for a call, the memory check included, ends with its last caller or with the daemon.
- `No diagnostics found` needs three things: a first run without imports whose count shows that this file is checked, a full run in whose output every line is known and fits the exit code, and a file that is still the same afterwards. One that was edited meanwhile is checked once more.
- Everything else answers `Not confirmed clean: <reason>`: a refused start, a time limit, a syntax error in an imported file, an error in the project's configuration, or `@ts-nocheck` in the file.
- After a refusal or a time limit the answer names the command to run instead, `bun check --no-script <file>`. `OMO_LSP_DAEMON_CHECK_COMMAND_PREFIX` (optional) is put in front of it, for example a command that waits until the machine has room. The daemon reads it when it starts.

A language server that reported running out of memory is not started again for the same project within the hour.

Examples:

```bash
LSP_TOOLS_MCP_PROJECT_CONFIG="$PWD/.opencode/lsp.json:$PWD/.omo/lsp.json:$PWD/.omo/lsp-client.json" node dist/cli.js mcp
LSP_TOOLS_MCP_USER_CONFIG="$HOME/.config/opencode/lsp.json" node dist/cli.js mcp
```

Example config file:

```json
{
	"lsp": {
		"typescript": {
			"command": ["typescript-language-server", "--stdio"],
			"extensions": [".ts", ".tsx", ".js", ".jsx"]
		}
	}
}
```

## Architecture

- `src/lsp/*` standalone LSP runtime (process management, JSON-RPC transport, configuration, diagnostics, workspace edits)
- `src/tools.ts` MCP tool definitions and handlers
- `src/mcp.ts` stdio MCP server entry and registration
- `src/cli.ts` standalone CLI entry (`mcp` subcommand only)
- `../lsp-daemon` shared authenticated OMO daemon/proxy layer used by Codex, OpenCode, and Senpi adapters

## Local Development

```bash
npm install
npm run check
npm test
npm pack --dry-run
```

## License

[MIT](LICENSE)
