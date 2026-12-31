# Tech stack

- TypeScript, strict mode; ESM (`"type": "module"`), `module`/`moduleResolution` NodeNext, target ES2022, `noEmit` (tsc is check-only).
- Runtime/test runner: Bun (`bun test`). Host: OpenCode >= 2.0.0; peer/dev dep `@opencode/plugin` ^2.0.0.
- Zero runtime dependencies; devDeps only (`@opencode/plugin`, `@types/node` ^24, `typescript` ^5.9).
- Package surface: `exports` = `./src/index.ts` only; `files` = src + README + LICENSE. `scripts/` and `test/` are dev-only and never shipped.
- Repo has `package-lock.json` (npm) but all scripts are Bun-based; README documents `npm install/test/typecheck` equivalents. Either package manager installs the same devDeps.
- Serena language server: typescript.