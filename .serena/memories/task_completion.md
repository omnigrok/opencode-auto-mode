# Task completion gate

A coding task is done when ALL of these pass from the project root:

1. `bun test` — full suite green (golden fixtures replayed on both surfaces).
2. `bun run typecheck` — `tsc --noEmit` clean.

Additional gates by change type:

- Shell classifier / static-tier change: `bun run review --all` must reproduce expected classifications; add/extend cases in `test/shell-fixtures.ts`.
- Reviewer-prompt or plugin-behavior change needing live proof: `bun run review --llm --model provider/model "<cmd>"` (exit 0/1 as expected).
- Jev-path change: `bun test` includes `test/jev.test.ts`; keep `jevRefusalLog` injected.

No formatter/linter is configured in this repo; do not invent one.