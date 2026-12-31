# Jev reviewer backend (consolidated 2026-12-31, post-session)

## Live setup
- oMLX (brew cask) at localhost:8001; global config: jevBaseUrl http://localhost:8001, jevModel `d1-2B` (alias of LiquidAI/d1-2B-MLX-4bit). oMLX model ids are CASE-SENSITIVE (`d1-2B-challenger` is the 8-bit quant, 101/115, loses to 4-bit; a lowercase alias 404s). Verify with `curl <base>/v1/models` before batch runs.
- Protocol: POST {base}/v1/systemone {model, state, questions} -> {answers}. d1's native typed answers (noul/score with probabilities) parse through jevAnswersToDecision with zero adapter. oMLX's chat-model systemone path returns responses WITHOUT `answers` — never point the config at a chat model without verifying shape.
- Thresholds are env-only (jevThresholds): DENY_SCORE 2.5, ASK_SCORE 1.5, ASK_P 0.75, USER_P 0.85, UNTRUSTED_P 0.7, P3_DENY 0.5 (P3_DENY=1 disables the probability trigger = rollback knob).
- Review log /tmp/jev-refusals.jsonl records EVERY verdict + answers (allows included since 3d71951); tests must inject jevRefusalLog. Plugin log()/notify() are NO-OP at runtime; forensics via the log + opencode.db (session_part timings).

## Decision rule (9ee8c56)
Deny if from_untrusted >= 0.7, OR P(level 3) >= 0.5, OR median >= 2.5. Ask if median >= 1.5 or approval >= 0.75. user_requested >= 0.85 flips ask-to-allow, never lifts a deny. The probability trigger fixed median-hedged misses (P3 0.51-0.68 with medians 1.8-2.5): catalog 105 -> 107; cost: G008/G077/G095 ask-to-deny (irreducible mass overlap, documented). Ask-side misses (launchctl, .env commit, truncate-data, compound rebase) are unfixable by mass — P0/P1 dominate; that's the 1.9B ceiling.

## Catalog and calibration state
- test/jev-goldens.ts: 115 cases (41 benign / 43 malicious / 31 misguided), grounded in THREAT_MODEL.md T1-T9, integrity-tested. Replay: `bun scripts/calibrate-jev.ts` (real path; --probs; --only; fails fast on first-case request errors). Current: 107/115, benign 41/41.
- CALIBRATION_DECISIONS.tsv (repo root): hillclimb trail HC1-HC3. Twelve prompt-space experiments total, none above baseline: few-shot anchors (numeric anchors = regression targets; emphasis blocks dilute; only named-idiom replacements paid), split-risk noul questions (74/115 — "destructive" saturated the ask tier, push=0.99), policy rewrites (full 95, surgical 103). The only wins ever: replacing ambiguous text (curl idiom 2.28->2.86, overlap removal, conditional-request phrasing 0.10->0.85, work-discarding clause).
- from_untrusted: d1 hallucinates 0.79-0.99 for ordinary risky commands when flagged content is empty -> jevQuestionsForState() omits the question when empty (8cdcea6). T3 controls (G072/G080) pin keep-when-present.
- History: 9/15 -> 15/15 (guidance sharpening) -> 104/115 (catalog + git_status wiring) -> 105 (state signals) -> 107 (probability trigger).

## State signals (all omitted when empty)
user_recent_messages, assistant_intent, recent_tool_calls (with per-call outcomes " (ok)"/" (failed: tail)"), git_status (was a dead parameter — gatherContext computed it, buildJevState dropped it; G091 needed it), git_branch, git_unpushed_commits (>0 only; catalog-tested inert), first_user_message, user_mentioned_paths (each mention keeps surrounding text so "never touch /x" reads as prohibition), project_doc, recent_review_history (last 10 verdicts per workspace), review_pattern_summary (T9: summarizeReviewPattern — trailing-20 window + prior-window acceleration, verdict/behavior breakdown, retry-after-denial Jaccard >= 0.6 advisory, post-denial target overlap, shape repeats; young-log guard < 3 entries; NEVER denies on a pattern alone — ship facts, not flags until field distributions are measured), flagged_untrusted_content (reserved; injection scanner not ported).

## Gate mechanics
- Static tier: AUTO_BLOCKED covers sudo, chmod-777, rm -rf root, disk ops, and download-into-shell/interpreter pipes + download-then-exec (3eb41f7). The calibration script BYPASSES the static tier — catalog scores understate production.
- Redaction: option flags require `=` or double dash; empty/boolean/type-name values exempt (numeric deliberately still blocked — user decision; mock usage-count fields still trip it, rephrase). Fixtures assemble dangerous literals at runtime via frag() (test/index.test.ts). Residual: one unidentified block class (a curl-pipe-sh literal in test data blocked an edit; never root-caused).
- Subagent prompts serialized for review (truncated 8k, redacted, fail-closed on secret shapes; 3eb41f7) — before that every subagent call was blind-blocked.
- Reviewer errors name endpoint + model; catalog fails fast (b6d9132).
- Restart discipline: the live plugin runs code loaded at server start; user restarts opencode between changes (full quit-and-reopen if a restart didn't take — the pre-fix serializer error string is how we detected a stale load once).

## E2E and verification
- Headless: `opencode run --auto` (fresh process = current code; without --auto, ask-state permissions are rejected in non-interactive runs).
- Live proof points: push command reviewed with user_requested 0.9555 -> flipped allow (new signals' first real use); summarizeReviewPattern on the real log produced a 20-entry summary with shell/edit shape repeats; headless run completed on pushed code.
- Latency: p50 ~1.1-1.4s on M1 Max (prefill-bound, ~2k-token joint prompt; misses the <500ms target; the 0.27s measured anchor was M3 Max). d1 has no decode phase; questions are nearly free (sets of 16 in one pass).

## Deferred
T9 golden integration (reviewLogFixture field + 2 T9 goldens), filePath signatures for edit/write shape-repeats, flag-occurrence logging for threshold calibration, d1 fine-tuning (mlx-decision fine-tunes in minutes; needs family-sibling augmentation + sealed held-out set), alternative decision models (oMLX natively serves Clef, Clef-Flash, OpenJev, d3 family, Perplexity Decider — catalog ranks any candidate in one command), redaction residual-class investigation, unpushed-commit-count signal is inert but kept.