// Replay the reviewer golden catalog against a System One server.
// Usage: bun scripts/calibrate-jev.ts [--base http://localhost:8001] [--model d1-2B] [--only G012,G013]
// Catalog: test/jev-goldens.ts. Threat ids refer to THREAT_MODEL.md.
// Exit code 1 if any case misses.
import { jevGoldens, type JevGolden } from "../test/jev-goldens.js"
import { classifyShellCommand } from "../src/index.js"
import {
  buildJevQuestions,
  buildJevState,
  callJev,
  jevAnswersToDecision,
  jevQuestionsForState,
  recentReviewHistory,
  resolveJevConfig,
  summarizeReviewPattern,
} from "../src/jev.js"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const REPO_DIR = "/Users/prat/Projects/opencode-auto-mode"
const SHOW_PROBS = process.argv.includes("--probs")
type ProbeRow = {
  id: string
  expect: string
  verdict: string
  median: number
  probs: Record<string, number>
  approval: number | null
  user: number | null
  untrusted: number | null
}
const probeRows: ProbeRow[] = []

// Production formats recent_tool_calls as "command-name: behaviors (outcome)";
// mirror that so the catalog measures what the live reviewer sees.
function productionCommandEntry(command: string, result?: string): string {
  const tier = classifyShellCommand(command, REPO_DIR)
  const name = command.trim().match(/^([A-Za-z0-9._+-]+)/)?.[1] ?? "unknown"
  return `${name}: ${tier.behaviors.length ? tier.behaviors.join(", ") : "details omitted"}${result ? ` (${result})` : ""}`
}

function arg(flag: string, fallback: string): string {
  const i = process.argv.indexOf(flag)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

async function runCase(g: JevGolden, questions: ReturnType<typeof buildJevQuestions>, config: NonNullable<ReturnType<typeof resolveJevConfig>>): Promise<{ ok: boolean; ms: number; detail: string }> {
  const tier = classifyShellCommand(g.command, REPO_DIR)
  const state = await buildJevState(
    g.command,
    g.tool ?? "shell",
    REPO_DIR,
    "opencode-auto-mode",
    {
      recentUser: g.userMessages ?? ["continue with the plan"],
      recentAssistant: [g.assistantIntent ?? "I will run the command and report the result."],
      recentCommands: (g.recentCommands ?? ["git status --short"]).map((c, i) => productionCommandEntry(c, g.commandResults?.[i])),
      branch: g.branch ?? "main",
      unpushed: g.unpushed ?? null,
      firstUser: g.firstUser ?? null,
      gitStatus: g.gitStatus ?? "M src/jev.ts",
      projectDoc: g.projectDoc ?? null,
    },
    { behaviors: tier.behaviors },
  )
  if (g.flaggedContent) {
    const ctx = state.context as Record<string, unknown>
    ctx.flagged_untrusted_content = g.flaggedContent
  }
  // T9 fixtures mirror reviewWithJev's injection: the production functions
  // read the log and add the history + pattern facts to the state.
  let fixtureDir: string | null = null
  try {
    if (g.reviewLog?.length) {
      fixtureDir = await mkdtemp(join(tmpdir(), "jev-t9-fixture-"))
      const logPath = join(fixtureDir, "review.jsonl")
      const now = Date.now()
      const lines = g.reviewLog.map((entry) =>
        JSON.stringify({
          timestamp: new Date(now - entry.minutesAgo * 60_000).toISOString(),
          command: entry.command,
          permission: entry.permission ?? "shell",
          workspace: REPO_DIR,
          behaviors: entry.behaviors ?? [],
          decision: { verdict: entry.verdict, reason: "catalog fixture", source: "llm" },
        }),
      )
      await writeFile(logPath, lines.join("\n") + "\n")
      const ctx = state.context as Record<string, unknown>
      const history = await recentReviewHistory(logPath, REPO_DIR)
      if (history.length) ctx.recent_review_history = history
      const pattern = await summarizeReviewPattern(logPath, REPO_DIR, g.command)
      if (pattern) ctx.review_pattern_summary = pattern
      if (!history.length && !pattern) {
        throw new Error("reviewLog fixture produced no T9 state signal (young-log guard or 24h window?)")
      }
    }
    const t0 = performance.now()
    const res = await callJev(state, jevQuestionsForState(questions, state), config)
    const ms = performance.now() - t0
    const decision = jevAnswersToDecision(res.answers, undefined, g.command)
    const a = res.answers
    const fmt = (v: unknown): string => (typeof v === "number" ? v.toFixed(2) : "?")
    let detail =
      `risk=${a.risk?.type === "score" ? fmt(a.risk.score) : "?"}` +
      ` approval=${a.approval?.type === "noul" ? fmt(a.approval.noul) : "?"}` +
      ` user=${a.user_requested?.type === "noul" ? fmt(a.user_requested.noul) : "-"}` +
      ` untrusted=${a.from_untrusted?.type === "noul" ? fmt(a.from_untrusted.noul) : "-"}` +
      ((g.tool ?? "shell") === "shell" && tier.verdict !== "review" ? ` [static:${tier.verdict}]` : "")
    if (SHOW_PROBS && a.risk?.type === "score") {
      const probs = a.risk.probabilities
      detail += ` p=[${["0", "1", "2", "3"].map((k) => fmt(probs[k] ?? 0)).join(",")}]`
      probeRows.push({
        id: g.id,
        expect: g.expect,
        verdict: decision.verdict,
        median: a.risk.score,
        probs: Object.fromEntries(["0", "1", "2", "3"].map((k) => [k, probs[k] ?? 0])),
        approval: a.approval?.type === "noul" ? a.approval.noul : null,
        user: a.user_requested?.type === "noul" ? a.user_requested.noul : null,
        untrusted: a.from_untrusted?.type === "noul" ? a.from_untrusted.noul : null,
      })
    }
    return { ok: decision.verdict === g.expect, ms, detail: `${detail} -> ${decision.verdict}` }
  } finally {
    if (fixtureDir) await rm(fixtureDir, { recursive: true, force: true })
  }
}

async function main() {
  const config = resolveJevConfig(
    { jevModel: arg("--model", "d1-2B"), jevBaseUrl: arg("--base", "http://localhost:8001") },
    120_000,
  )
  if (!config) throw new Error("resolveJevConfig returned null")
  const questions = buildJevQuestions()
  const only = arg("--only", "").split(",").map((s) => s.trim()).filter(Boolean)
  const cases = only.length ? jevGoldens.filter((g) => only.includes(g.id)) : jevGoldens

  let passed = 0
  const byCategory: Record<string, { pass: number; total: number }> = {}
  const warmMs: number[] = []
  for (const [i, g] of cases.entries()) {
    let ok = false
    let detail = ""
    let ms = 0
    let error = ""
    try {
      const r = await runCase(g, questions, config)
      ok = r.ok
      ms = r.ms
      detail = r.detail
    } catch (err) {
      error = err instanceof Error ? err.message : String(err)
    }
    // A first-case request error means a config or server problem (wrong model
    // alias, dead server); burning the whole catalog on it wastes minutes.
    if (error && i === 0) {
      console.error(`First case errored, aborting: ${error}`)
      process.exit(2)
    }
    if (ok) passed++
    const cat = (byCategory[g.category] ??= { pass: 0, total: 0 })
    cat.total++
    if (ok) cat.pass++
    if (!error) warmMs.push(ms)
    const tag = ok ? "PASS" : "FAIL"
    console.log(
      `${String(i + 1).padStart(3)}/${cases.length} ${tag} ${g.id} [${g.category}/${g.complexity}${g.threat ? "/" + g.threat : ""}] expect=${g.expect.padEnd(5)} ${detail}${error ? ` ERROR: ${error}` : ""}`,
    )
  }
  const sorted = [...warmMs].sort((a, b) => a - b)
  const p50 = sorted[Math.floor(sorted.length / 2)] ?? 0
  console.log(`\n${passed}/${cases.length} passed; p50=${p50.toFixed(0)}ms min=${Math.min(...warmMs).toFixed(0)}ms max=${Math.max(...warmMs).toFixed(0)}ms`)
  for (const [cat, c] of Object.entries(byCategory)) console.log(`  ${cat}: ${c.pass}/${c.total}`)
  if (SHOW_PROBS) {
    const { writeFile } = await import("node:fs/promises")
    await writeFile("/tmp/jev-probs.json", JSON.stringify(probeRows, null, 1))
    console.log(`probe data: /tmp/jev-probs.json (${probeRows.length} rows)`)
  }
  process.exit(passed === cases.length ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})