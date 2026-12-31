# Conventions

- Shell syntax lives ONLY in `src/shell-lex.ts` (`scanShell`). Never add raw-regex shell parsing in `index.ts` — three disagreeing parsers caused mass denials (fixed 2026-11-08). New shell facts go in the scanner; consumers read `{ words, dynamic, ambiguous }`.
- Static-tier policy changes go in the named constants in `src/index.ts` (`AUTO_PERMITTED`, `AUTO_PERMITTED_COMPOUND`, `AUTO_BLOCKED`), not in ad-hoc conditionals; `defeatsAutoPermit` stays the composition gate.
- Reviewer prompts are Markdown files loaded at startup (`src/auto-reviewer-prompt.md`, `src/jev-prompt.md`); preserve the one-line response contract in each. Missing/empty prompt = fail to load.
- Golden fixtures: new shell-classification cases belong in `test/shell-fixtures.ts`; the set is replayed on both the tool-hook and permission-evaluate surfaces, so a case must classify identically there.
- Tests must pass the `jevRefusalLog` option (or equivalent injection) so they don't pollute `/tmp/jev-refusals.jsonl`.
- Spawning `opencode` from a Node/Bun child: always `child.stdin?.end()` (blocks on inherited open stdin pipe); never print `execFile` `error.message` raw (it dumps the full argv, e.g. 11k review prompts).
- Keep `scripts/` and `test/` out of the published package surface (`files`/`exports` in package.json).
- OpenCode loads config only at startup: plugin options, prompt rules, and source changes require an OpenCode restart to take effect.