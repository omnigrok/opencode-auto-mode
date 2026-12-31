# Commands

- `bun test` — full suite (includes `test/shell-fixtures.ts` golden set on both review surfaces).
- `bun run typecheck` — `tsc --noEmit`.
- `bun run review "<cmd>"` — offline static-tier replay; prints ALLOW (static) / REVIEW / BLOCK + reason. Flags: `--all` (golden fixture replay), `--llm [--model provider/model]` (real reviewer via `opencode run --agent auto-reviewer`), `--cwd`, `--json`, `--timeout`. Exit codes: 0 allowed/reviewable, 1 blocked, 2 reviewer-invocation or usage failure.
- `npm install` — dev deps (README's documented form; `bun install` also works).
- `npm pack --dry-run` — inspect published package contents.
- `opencode models <provider>` — list model ids for the reviewer `model` option.
- `OPENCODE_PURE=1 opencode` — recovery session with external plugins disabled (use when a broken reviewer model blocks config edits; base `ask` permission rule keeps native prompts).

## Env vars

- `OPENCODE_AUTO_REVIEWER_MODEL` — reviewer model fallback (option `model` takes precedence).
- `OPENCODE_AUTO_REVIEWER_TIMEOUT_MS` — review timeout fallback (option `timeoutMs` takes precedence; clamped 1000–300000).
- `OPENCODE_AUTO_REVIEWER_MODE` — `session` (default, binary ALLOW/BLOCK) vs `jev` (three-valued; see `mem:jev`).

Darwin notes: standard BSD userland; `git`, `ls`, `grep` behave conventionally. Nothing project-specific differs from a standard unix shell.