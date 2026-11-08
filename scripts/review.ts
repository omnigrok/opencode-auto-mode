// One-shot shell-command reviewer: prints the static tier and, with --llm,
// asks the real auto-reviewer agent through the opencode CLI (argv only, no
// shell spawning).

import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"

import { buildStandaloneReviewRequest, classifyShellCommand } from "../src/index.js"
import { shellFixtures } from "../test/shell-fixtures.js"

const DEFAULT_TIMEOUT_MS = 120_000

function usage(detail?: string): never {
  console.error(`usage: bun scripts/review.ts [flags] "<command>"

  --cwd DIR                 workspace directory for git context (default: process.cwd())
  --llm                     after the static tier, ask the real reviewer via opencode
  --model provider/model    model passed to opencode run for --llm
  --json                    machine-readable output
  --all                     replay every fixture in test/shell-fixtures.ts
  --timeout MS              reviewer invocation timeout (default ${DEFAULT_TIMEOUT_MS})`)
  console.error(detail ? `\nerror: ${detail}` : "")
  process.exit(2)
}

type Options = {
  command: string | null
  cwd: string
  llm: boolean
  model: string | null
  json: boolean
  all: boolean
  timeoutMs: number
}

function parseArgs(argv: string[]): Options {
  const options: Options = { command: null, cwd: process.cwd(), llm: false, model: null, json: false, all: false, timeoutMs: DEFAULT_TIMEOUT_MS }
  let index = 0
  let noMoreFlags = false
  while (index < argv.length) {
    const arg = argv[index] ?? ""
    if (!noMoreFlags && arg === "--") { noMoreFlags = true; index += 1; continue }
    if (!noMoreFlags && arg.startsWith("--")) {
      switch (arg) {
        case "--llm": options.llm = true; break
        case "--json": options.json = true; break
        case "--all": options.all = true; break
        case "--cwd": index += 1; options.cwd = argv[index] ?? usage("--cwd needs a directory"); break
        case "--model": {
          index += 1
          const value = argv[index] ?? ""
          if (!value.includes("/") || value.startsWith("/")) usage("--model needs provider/model")
          options.model = value
          break
        }
        case "--timeout": {
          index += 1
          const value = Number(argv[index])
          if (!Number.isFinite(value) || value <= 0) usage("--timeout needs positive milliseconds")
          options.timeoutMs = value
          break
        }
        default: usage(`unknown flag ${arg}`)
      }
      index += 1
      continue
    }
    if (options.command === null) options.command = arg
    else usage("expected exactly one command")
    index += 1
  }
  return options
}

function printStatic(command: string, directory: string): ReturnType<typeof classifyShellCommand> {
  const tier = classifyShellCommand(command, directory)
  if (tier.verdict === "allow") console.log("ALLOW (static)")
  else if (tier.verdict === "block" && tier.incomplete) console.log(`BLOCK (incomplete): ${tier.reason}`)
  else if (tier.verdict === "block") console.log(`BLOCK (static): ${tier.reason}`)
  else console.log(`REVIEW (${tier.behaviors.length ? tier.behaviors.join(", ") : "no behaviors detected"})`)
  return tier
}

// The plugin's own parseDecision rejects multiline or unclear replies because
// a mixed answer must fail closed in production; this runner only needs the
// decision line, so it keeps a deliberately local one-line regex.
function parseDecisionLine(text: string): "allow" | "block" | null {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const last = lines[lines.length - 1] ?? ""
  if (/^ALLOW:/i.test(last)) return "allow"
  if (/^BLOCK:/i.test(last)) return "block"
  return null
}

function runReviewerAgent(message: string, model: string | null, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = ["run", "--agent", "auto-reviewer", ...(model ? ["--model", model] : []), message]
    // The child would block reading an inherited open stdin pipe, so stdin
    // is closed immediately; opencode then treats the argv message as complete.
    const child = execFile("opencode", args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        const failure = error as Error & { code?: number | string; killed?: boolean; signal?: string }
        // error.message repeats the full argv including the multi-KB review
        // message; keep it out so the operator can see the real cause.
        const cause = failure.killed ? `timed out after ${timeoutMs}ms (signal ${failure.signal ?? "kill"})` : `exited with code ${failure.code ?? failure.signal ?? "unknown"}`
        reject(new Error(`opencode run ${cause}${stderr.trim() ? `; stderr: ${stderr.trim().slice(0, 400)}` : ""}`))
      } else resolve(stdout)
    })
    child.stdin?.end()
  })
}

async function replayFixtures(directory: string): Promise<number> {
  let failures = 0
  console.log(`${"RESULT".padEnd(7)} ${"VERDICT".padEnd(8)} ${"EXPECTED".padEnd(8)} COMMAND`)
  for (const fixture of shellFixtures) {
    const tier = classifyShellCommand(fixture.command, directory)
    const reasonOk = tier.verdict !== "block" || !fixture.reason || tier.reason.includes(fixture.reason)
    const pass = tier.verdict === fixture.verdict && reasonOk
    if (!pass) failures += 1
    const label = fixture.command.replace(/\s+/g, " ").trim().slice(0, 72)
    console.log(`${pass ? "PASS" : "FAIL".padEnd(5)} ${tier.verdict.padEnd(8)} ${fixture.verdict.padEnd(8)} ${label}`)
  }
  console.log(`\n${shellFixtures.length - failures}/${shellFixtures.length} fixtures match`)
  return failures === 0 ? 0 : 1
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2))
  if (options.all) return replayFixtures(options.cwd)
  if (options.command === null) usage("a command is required unless --all")
  const command = options.command
  const tier = printStatic(command, options.cwd)
  if (options.json) console.log(JSON.stringify({ command, cwd: options.cwd, ...tier }))
  if (!options.llm) return tier.verdict === "allow" || tier.verdict === "review" ? 0 : 1
  if (tier.verdict === "block") {
    console.error("static tier denied the command; the reviewer would not be consulted")
    return 1
  }
  const prompt = (await readFile(new URL("../src/auto-reviewer-prompt.md", import.meta.url), "utf8")).trim()
  const request = await buildStandaloneReviewRequest(command, options.cwd)
  try {
    const output = await runReviewerAgent(`${prompt}\n\n${request}`, options.model, options.timeoutMs)
    const decision = parseDecisionLine(output)
    if (decision === null) {
      console.error(`could not parse a decision line from the reviewer: ${output.trim().slice(0, 300) || "(empty output)"}`)
      return 2
    }
    console.log(output.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? "")
    return decision === "allow" ? 0 : 1
  } catch (error) {
    console.error(`reviewer invocation failed: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }
}

process.exitCode = await main()
