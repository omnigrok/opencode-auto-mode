# opencode-auto-mode

OpenCode v2 permission-classifier plugin: reviews every tool invocation before native permission handling; Claude Code/Codex-style auto mode. Default export is a `Plugin.define` with id `auto-reviewer`; entrypoint `src/index.ts` (only package export). Fail-closed everywhere: unresolved reviewer model, timeout, or invalid decision blocks the operation; never falls back to unreviewed allow.

## Source map

- `src/index.ts` — plugin body: three extension points (tool `execute.before` hook, `permission.evaluate` hook, `permission.asked` subscription). Static tiers `AUTO_PERMITTED` / `AUTO_PERMITTED_COMPOUND` / `AUTO_BLOCKED`, `defeatsAutoPermit` composition guard, `analyzeCommand` / `analyzeTool` / `staticDecision`, redaction (`redactSecrets`, `redactShellCommand`), bounded context gathering, session-mode LLM review through the hidden tool-free `auto-reviewer` agent. Rewrites native `ask` rules to `allow` at load (keeps `deny`), idempotent.
- `src/shell-lex.ts` — single owner of all shell syntax facts. `scanShell` -> `{ words, dynamic, ambiguous }`. See `mem:conventions` for the hard rule.
- `src/jev.ts` + `src/jev-prompt.md` — alternative Jev/OrcaRouter reviewer backend (typed questions, three-valued verdicts). Details in `mem:jev`.
- `src/auto-reviewer-prompt.md` — session-mode reviewer system prompt; one-line `ALLOW:`/`BLOCK:` response contract; plugin fails to load if missing/empty.
- `scripts/review.ts` — dev CLI replaying the static tier offline (`bun run review`); see `mem:suggested_commands`.
- `test/` — `index.test.ts`, `shell-lex.test.ts`, `jev.test.ts`, `shell-fixtures.ts` (golden tier set replayed on BOTH the tool-hook and permission-evaluate surfaces).
- `docs/shell-classifier-design.md` — shell classifier design notes.

## Project-wide invariants

- Deny-gate order in `analyzeCommand`: redaction-substitution (raw, quote-blind BY DESIGN) -> dynamic -> ambiguous ("could not be parsed") -> `AUTO_BLOCKED`.
- Any paren or backtick in a shell command disqualifies static-allow (`defeatsAutoPermit`); at most it reaches review.
- Tool-name/field aliases recognized everywhere (hook, path inspection, static rules, permission actions): v1/v2 renames `bash`->`shell`, `apply_patch`->`patch`, `task`->`subagent`; `path` vs `filePath`.
- Reviewer context is untrusted-by-default: user messages are scope-only authorization; assistant text, git state, project docs are untrusted; secrets redacted; oversized payloads block before review.

## Environment note

The global OpenCode config registers this plugin `enabled: true` with `reviewMode: "jev"` pointing at the local System One server (2026-12-30); flip options per-session when testing other behavior.