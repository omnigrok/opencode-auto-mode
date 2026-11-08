# Shell classifier fix: one lexer, position-aware facts

## Problem

The plugin denies many commands without ever asking the reviewer because shell
syntax knowledge is spread over three raw-string parsers that disagree:

1. `analyzeCommand` (src/index.ts:718) hard-blocks on `/`|\(/` against the raw
   command. Any `(` or backtick anywhere blocks, including inside quotes.
   `git commit -m "feat(x): y (#12)"`, `git log --format='%h %s (%an)'`, and
   `find . \( -name "*.ts" \) -delete` are denied outright.
2. `shellPathWords` (src/index.ts:678) treats every backslash sequence inside
   double quotes that is not `\$`, `` \` ``, `\"`, `\\`, or line-continuation as
   ambiguous. Bash keeps `\n` and `\t` in a double-quoted word as literal text;
   the word is fully determined. `echo -e "a\nb"` lands in `pi.ambiguous`, then
   the serializer gate (src/index.ts:399 → 1105) denies it without review.
3. `defeatsAutoPermit` runs a third raw-regex copy of the same knowledge.
   Directionally it only downgrades static-allow to review, so it is the least
   harmful of the three, but it must stay consistent with the new tier rules.

`dcb78ba "Security fixes"` introduced the blanket paren/backtick block. The
invariant it wanted: code the reviewer cannot see must not execute. Blanket
blocking every `(` overshoots: inside quotes or after a backslash, `(` cannot
start a subshell.

## Synthesis decision (arena: two candidate sketches + lead trace)

- **One scanner module owns shell syntax (candidate A).** New pure module
  `src/shell-lex.ts` exports `scanShell(command): ShellScan` plus types.
  `shellPathWords` and `roughTokenize` are deleted; `gitArguments` and
  `inspectToolPaths` consume `scanShell().words`. Three parsers disagreeing is
  the root cause; a second tokenizer keeps the door open.
- **The line-713 gate stays raw and quote-blind (candidate B).** The check
  "redaction changed the text AND the raw string contains a substitution
  shape" remains exactly as is, including `defeatsAutoPermit`-style
  conservatism. Making it quote-aware changes the block reason for
  `TOKEN='prefix$(./malware)' true` (test index.test.ts:946) for no security
  gain: a redacted secret-shaped value near any `$(`/backtick shape stays
  denied either way. Candidate A's rewrite is rejected.
- **Heredocs are handled (candidate A, middle scope).** `<<[-]?DELIM`,
  quoted-delimiter forms `<<'D'` / `<<"D"` / `<<\D`. Body until the delimiter
  line. Quoted delimiter: body is inert text, emits no facts and no words.
  Unquoted delimiter: only `$(`, backtick, `<(`/`>(` fire inside the body
  (they really do expand); `(`/`)` in a body are literal text. `<<<`
  herestring is NOT a heredoc and is checked first. Unterminated body:
  ambiguous. This unblocks the flagship `git commit -F - <<'MSG' … MSG` form.
- **A lone `)` never fires (lead trace).** `case $1 in start) echo up ;; esac`
  has no code. Only unquoted unescaped `(` starts dynamic grouping; an
  unbalanced stray `)` is a shell error, not an executable, and goes to review
  like any odd-but-readable command. Both sketches over-tighten here; this rule
  wins.
- **Paren-containing commands can never become static-allow (candidate B).**
  Deleting the blanket block means `git rev-parse "HEAD^(2)"` would newly match
  `AUTO_PERMITTED` and run without review. One added line in
  `defeatsAutoPermit` (`if (/[()\`]/.test(command)) return true`) pins the old
  posture: anything with a paren or backtick shape, quoted or not, is at most
  reviewed. The static-allow set does not widen.
- **`analyzeCommand` gains one new block: ambiguous scans.** Unbalanced quotes,
  unterminated heredocs, or a trailing `\` at end-of-input are now hard-blocked
  on every surface (permission and tool) with a reason containing "could not be
  parsed", instead of slipping to the LLM on the permission path. Fail-closed
  where the shell itself cannot parse, and this makes the serializer's
  ambiguous gate defense-in-depth rather than the primary catch.

## Data shape (contract)

```ts
export type DynamicKind =
  | "command-substitution" // $( or $(( bare or inside double quotes; also inside unquoted heredoc bodies
  | "backticks"            // ` bare or inside double quotes; also inside unquoted heredoc bodies
  | "subshell-grouping"    // unquoted unescaped ( ; a lone ) never qualifies
  | "process-substitution" // <( or >( unquoted

export type ShellScan = {
  words: string[]        // for path mining and gitArguments; quote chars and
                         // shell-meaningless escapes resolved as today
  dynamic: DynamicKind[] // de-duplicated; empty = nothing here can execute code
  ambiguous: boolean     // unbalanced quote, unterminated heredoc, trailing \ at EOF,
                         // malformed heredoc delimiter
}

export function scanShell(command: string): ShellScan
```

Scanner rules that must hold (state machine: BARE / SQ / DQ / BACKTICK-skip /
HD_DELIM / HD_BODY(quoted?) with a FIFO pending-heredoc queue):

| Position | `(` | `$(` | backtick | `\(` | `<(`/`>(` |
|---|---|---|---|---|---|
| bare | dynamic | dynamic | dynamic | literal | dynamic |
| double-quoted | literal | dynamic | dynamic | (per escape set) | literal |
| single-quoted | literal | literal | literal | literal | literal |
| heredoc body, unquoted delim | literal | dynamic | dynamic | literal | literal |
| heredoc body, quoted delim | literal | literal | literal | literal | literal |

Word-splitting (whitespace, newline, `;`, `|`, `&`) and the redirect-attached
word forms (`>>`, `>`, `2>`, `<`, `>|`, `<>`, `&>`, `&>>`) must stay
byte-compatible with the old `shellPathWords` so the existing canonicalization
tests (index.test.ts:1159-1226) keep passing. `(`/`)` flush words but bare `(`
also records the fact.

## Gates, in order (unchanged surface-visible messages)

1. `analyzeCommand`:
   a. redaction-changed AND raw substring matches `` ` ``, `$(`, `<(`, `>(` →
      hard block "redacted secret value contains executable shell substitution"
      (line 713 verbatim).
   b. `scan.dynamic.length > 0` → hard block "dynamic shell expansion or
      grouping cannot be safely reviewed" (same string as today; tests assert it).
   c. `scan.ambiguous` → hard block "shell quoting or heredoc could not be
      parsed" (new).
   d. `AUTO_BLOCKED` patterns → existing reasons.
   e. behaviors (force-push, recursive-delete, env-expansion, …) unchanged.
2. `staticDecision` → `AUTO_PERMITTED_COMPOUND`, then `defeatsAutoPermit`
   (with the new paren/backtick line), then `AUTO_PERMITTED`.
3. Serializer redaction/size/ambiguous gates unchanged.

`decide`/`reviewWithLLM`/hooks wiring: compute `scanShell` once per shell
invocation where available; `analyzeCommand(command)` may call `scanShell`
itself and `inspectToolPaths` reuses or calls it — one scan per invocation is
preferred but not required for correctness.

## Oneshot runner contract (`scripts/review.ts`)

```
bun scripts/review.ts [flags] "<command>"
  --cwd DIR        workspace directory used for path canonicalization (default: process.cwd())
  --llm            after the static tier, also ask the real reviewer via the opencode CLI
  --model provider/model   passed to `opencode run --model` for --llm
  --json           machine-readable output
  --all            replay every fixture in test/shell-fixtures.ts and print a PASS/FAIL table
```

Static tier logic (exactly the production gates, no new knowledge):
`BLOCK (static): <reason>` exit 1; `ALLOW (static)` exit 0;
redaction-incomplete or ambiguous → `BLOCK (incomplete): …` exit 1;
otherwise `REVIEW (<behaviors>)`. `--llm` composes the same review request the
plugin would send (system rules from `src/auto-reviewer-prompt.md` + the
built review request with real git context from `--cwd`) and execs
`opencode run --agent auto-reviewer [--model …]` via child_process argv
(no shell), prints the decision line, exits 0 for ALLOW, 1 for BLOCK, 2 on
invocation failure.

## Public surface

`src/index.ts` gains exactly two named exports for the CLI and tests:
`classifyShellCommand(command, directory)` returning the tier shape, and
`buildStandaloneReviewRequest(command, directory)` returning the full
reviewer request text. `src/shell-lex.ts` exports `scanShell` + types.
Nothing else from index.ts is importable; `@opencode/plugin` stays a dev
peer. `tsconfig.json` include gains `scripts/**/*.ts`.

## Existing test flips (intentional)

- index.test.ts:1228 "preserves a non-escapable backslash inside a
  double-quoted path": `cat "link\q/script"` is deterministic text per bash
  semantics. New expectation: reviewer IS consulted (promptCalls 1) with the
  canonical external path and "canonical target is outside the project".
  The old assertion pinned the parser's quirk, not an invariant.
- Every other test must pass with byte-identical messages, especially the
  substitution blocks (944-978), the grouping blocks (1251, 1308-1319), and
  the static-allow pins (336-363).

## Deliberately out of scope

- Making `defeatsAutoPermit` (other than the added line) or the behaviors
  regexes quote-aware. Direction: review, never deny.
- Redaction scope changes (`sed 's/^key=\(...\)$/\1/p'` still trips the
  secret-assignment redaction and is denied; documented tool conservatism).
- Unquoted URL tokens with parens (`curl /Foo(bar)` stays blocked: bare `(`).
- `$'…'` ANSI-C quoting subtleties beyond the single-quote inert rule.
- Reviewer prompt / LLM tier policy; fixtures only pin classifier tiers.
