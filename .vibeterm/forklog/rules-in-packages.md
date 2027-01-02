# Repository rules reach the packages in it

By [`ses_d66e99fd0ffe66DO4aM1bhMGhJ`](https://portal.vibeterm.m1pro.ts.nowaker.net/session/ses_d66e99fd0ffe66DO4aM1bhMGhJ), 2027-01-02. Both faults were found by [`ses_d28dcf86effeC65U0Vl4ft7MHN`](https://portal.vibeterm.desktop.ts.nowaker.net/session/ses_d28dcf86effeC65U0Vl4ft7MHN), who wanted `.claude/rules/*.md` in opencode-tools.

- **A file in a package got none of the repository's rules.** The walk up for `.claude/rules`, `.omo/rules`, `.cursor/rules` and `.github/instructions` ended at the nearest folder with a `package.json`, `Cargo.toml` and so on. It now ends at the root of the Git repository. Nothing in the history says that the early end was meant: the markers came with the hook (`fcdfcd3186`) to find a root for files outside the session's folder.
- The boundary is the repository of the file, not the session's folder. A worktree, a submodule or a repository inside another one has its own `.git` and takes no rules from outside, so a file in `.vibeterm/worktrees/x` follows that worktree's rules only.
- **Patterns stay relative to the project that holds the rule.** A package's `paths: src/**` still means its own `src`; the repository's patterns start at the repository.
- **One listed folder could silence the repository's rules for a whole session.** Reading a folder that is a project root looks from the folder above, outside the boundary, so the scan kept nothing, and that empty result was remembered by folder alone. The boundary is part of the key now.
- Codex has a finder of its own (`src/engine/finder.ts`), which starts from the session's project root and is unchanged.
