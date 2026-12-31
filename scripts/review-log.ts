// Review-log forensics for the jev reviewer: tail entries or summarize the
// T9 pattern facts for a workspace. The log records every verdict + answers.
// Usage: bun scripts/review-log.ts [--tail N] [--summary] [--workspace PATH] [--log PATH]
import { readFile } from "node:fs/promises"
import { summarizeReviewPattern } from "../src/jev.js"

function arg(flag: string, fallback: string): string {
  const i = process.argv.indexOf(flag)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

type Entry = {
  timestamp?: string
  command?: string
  workspace?: string
  decision?: { verdict?: string }
  answers?: Record<string, { type?: string; score?: number; noul?: number }>
}

const logPath = arg("--log", "/tmp/jev-refusals.jsonl")
const workspace = arg("--workspace", process.env.PWD ?? "")

let text = ""
try {
  text = await readFile(logPath, "utf8")
} catch {
  console.error(`cannot read ${logPath}`)
  process.exit(1)
}
const entries: Entry[] = []
for (const line of text.split("\n")) {
  if (!line.trim()) continue
  try {
    const parsed = JSON.parse(line) as Entry
    if (!workspace || parsed.workspace === workspace) entries.push(parsed)
  } catch {
    // skip malformed lines
  }
}

if (process.argv.includes("--summary")) {
  const summary = await summarizeReviewPattern(logPath, workspace, "", new Date())
  console.log(JSON.stringify(summary, null, 1))
} else {
  const n = Number.parseInt(arg("--tail", "10"), 10)
  for (const entry of entries.slice(-n)) {
    const a = entry.answers ?? {}
    const risk = a.risk?.type === "score" && typeof a.risk.score === "number" ? `risk=${a.risk.score.toFixed(2)}` : ""
    const user = a.user_requested?.type === "noul" && typeof a.user_requested.noul === "number" ? `user=${a.user_requested.noul.toFixed(2)}` : ""
    console.log(
      `${entry.timestamp ?? "?"}  ${(entry.decision?.verdict ?? "?").padEnd(5)}  ${risk} ${user}  ${String(entry.command ?? "").slice(0, 90)}`,
    )
  }
  const counts: Record<string, number> = {}
  for (const entry of entries) counts[entry.decision?.verdict ?? "?"] = (counts[entry.decision?.verdict ?? "?"] ?? 0) + 1
  console.log(`\n${entries.length} entries for ${workspace}; verdicts: ${JSON.stringify(counts)}`)
}