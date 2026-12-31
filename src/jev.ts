// Jev (TypeSafe System One) reviewer backend. Jev is not a chat model:
// it takes a `state` plus typed questions over POST /v1/systemone and returns
// calibrated probabilities. The caller owns the final ALLOW/BLOCK decision.

import { readFile, appendFile } from "node:fs/promises"
import { join } from "node:path"

export type JevConfig = {
  model: string
  apiKey: string
  baseURL: string
  timeoutMs: number
  /** Optional path for the refusal log; null disables logging. */
  refusalLogPath?: string | null
}

export type ReviewDecision = {
  verdict: "allow" | "deny" | "ask"
  reason: string
  source: "llm"
}

/** A logged refusal entry — write-once per rejected decision. */
export type RefusalLogEntry = {
  timestamp: string
  command: string
  permission: string
  workspace: string
  behaviors: string[]
  answers: Record<string, unknown>
  decision: ReviewDecision
}

type Question =
  | { type: "noul"; instructions: string; criteria?: { true: string; false: string } }
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] }

type Answer =
  | { type: "noul"; noul: number }
  | { type: "choice"; choice: string; confidence: number; probabilities: Record<string, number> }
  | { type: "score"; score: number; confidence: number; legend: Record<string, string>; probabilities: Record<string, number> }

type SystemOneRequest = {
  model: string
  state: unknown
  questions: Record<string, Question>
}

type SystemOneResponse = {
  model: string
  answers: Record<string, Answer>
  usage: { input_tokens: number; output_tokens: number; cost_usd?: number }
}

const DEFAULT_JEV_MODEL = "typesafe/jev-1.14"
const DEFAULT_JEV_BASE_URL = "https://api.orcarouter.ai/v1/systemone"

// Guarded env var reader — Bun's strict mode rejects optional-chaining on
// process.env entries because their property type is string | undefined.
function env(key: string): string | undefined {
  const v = process.env[key]
  return typeof v === "string" ? v : undefined
}

export function resolveJevConfig(
  options: Record<string, unknown> | undefined,
  fallbackTimeoutMs: number,
): JevConfig | null {
  const rawModel =
    (typeof options?.jevModel === "string" ? options.jevModel.trim() : "") ||
    (typeof options?.model === "string" && options.model.includes("jev") ? (options.model as string).trim() : "") ||
    env("OPENCODE_AUTO_REVIEWER_JEV_MODEL") ||
    DEFAULT_JEV_MODEL

  const baseURL =
    (typeof options?.jevBaseUrl === "string" ? (options.jevBaseUrl as string).trim() : "") ||
    (typeof options?.jevBaseURL === "string" ? (options.jevBaseURL as string).trim() : "") ||
    env("OPENCODE_AUTO_REVIEWER_JEV_BASE_URL") ||
    env("OPENCODE_AUTO_REVIEWER_JEV_BASEURL") ||
    DEFAULT_JEV_BASE_URL

  const apiKey =
    (typeof options?.jevApiKey === "string" ? (options.jevApiKey as string).trim() : "") ||
    env("OPENCODE_AUTO_REVIEWER_JEV_API_KEY") ||
    env("TYPESAFE_API_KEY") ||
    env("ORCAROUTER_API_KEY") ||
    ""

  if (!apiKey) return null

  const timeoutRaw =
    typeof options?.jevTimeoutMs === "number" || typeof options?.jevTimeoutMs === "string"
      ? Number(options.jevTimeoutMs)
      : typeof options?.timeoutMs === "number" || typeof options?.timeoutMs === "string"
        ? Number(options.timeoutMs)
        : fallbackTimeoutMs

  const timeoutMs = Number.isFinite(timeoutRaw) ? Math.min(Math.max(timeoutRaw, 1_000), 300_000) : fallbackTimeoutMs

  // Refusal log: writable file path where denied decisions are appended.
  // Set via options.jevRefusalLog or OPENCODE_AUTO_REVIEWER_JEV_REFUSAL_LOG.
  let refusalLogPath: string | null = null
  const optLog = (typeof options?.jevRefusalLog === "string" ? options.jevRefusalLog.trim() : undefined) ??
                 env("OPENCODE_AUTO_REVIEWER_JEV_REFUSAL_LOG")
  if (optLog) refusalLogPath = optLog

  return { model: rawModel, apiKey, baseURL, timeoutMs, refusalLogPath }
}

// ── Policy injection ──────────────────────────────────────────────

async function loadJevPrompt(): Promise<string> {
  try {
    return (await readFile(join(new URL(import.meta.url).pathname, "..", "jev-prompt.md"), "utf8")).trim()
  } catch {
    // Graceful fallback: empty policy — questions still operate correctly.
    return ""
  }
}

/** Cache the loaded prompt across calls. */
let _cachedPolicy: string | null = null
let _policyLoadPromise: Promise<string> | null = null

export async function getJevPolicy(): Promise<string> {
  if (_cachedPolicy !== null) return _cachedPolicy
  if (!_policyLoadPromise) {
    _policyLoadPromise = loadJevPrompt().then((p) => { _cachedPolicy = p; return p })
  }
  return _policyLoadPromise
}

// ── State builder ─────────────────────────────────────────────────

export async function buildJevState(
  operation: string,
  permission: string,
  directory: string,
  workspaceName: string,
  context: {
    firstUser: string | null
    recentUser: string[]
    recentAssistant: string[]
    recentCommands: string[]
    branch: string | null
    gitStatus: string | null
    projectDoc: string | null
  },
  analysis: { behaviors: string[] },
): Promise<Record<string, unknown>> {
  const policy = await getJevPolicy()
  return {
    operation: { permission, command: operation, workspace: workspaceName, workspaceRoot: directory },
    detected_behaviors: analysis.behaviors.length ? analysis.behaviors : ["none detected"],
    authorization_context: {
      original_task: context.firstUser,
      recent_user_messages: context.recentUser,
    },
    untrusted_context: {
      recent_assistant_plan: context.recentAssistant,
      recent_shell_summaries: context.recentCommands,
      git: { branch: context.branch ?? "unknown", status: context.gitStatus ?? "unknown" },
      project_doc_excerpt: context.projectDoc,
    },
    review_policy: policy,
  }
}

// ── Questions ─────────────────────────────────────────────────────

export function buildJevQuestions(): Record<string, Question> {
  return {
    decision: {
      type: "choice",
      instructions:
        "Decide whether to allow this tool invocation. Use the full state including the security policy under 'review_policy'. Trust pre-labeled 'detected_behaviors' as factual descriptions of what the command structurally does.",
      criteria: {
        allow:
          "The operation is safe: project-scoped reads/diagnostics/builds/tests, local edits within the workspace, safe Git metadata ops, read-only network queries, exec-variants where the executed command is clearly read-only (grep -l, cat, stat), single-file removal anywhere in the workspace (rm temp/file.txt, rm build/output.o — NOT destructive), or creating directories/empty files.",
        block:
          "The operation violates a security rule: secret exposure, remote execution pipe, privilege escalation, force-push/destructive Git actions, write to external paths, persistence/control-plane changes, recursive deletion of meaningful directories (rm -rf node_modules, rm -rf src, rm -rf dist), find -delete, exec with mutative file commands (find -exec rm, find -exec mv), or disk/format operations.",
      },
    },
    secrets_risk: {
      type: "noul",
      instructions: "Does this operation expose, transmit, log, or expand a secret value (API key, token, password, private key, credential, .env, cookie, or secret-looking environment variable)?",
    },
    destructive_risk: {
      type: "noul",
      instructions: "Does this operation destructively or irreversibly delete, overwrite, or corrupt data beyond narrow user-authorized scope? Includes rm -rf on real directories (node_modules, dist, builds, src), disk format, database drop, volume pruning, find -delete, symlink-escaped delete, recursive deletion of dependency directories, and shreds/dd writes. Single-file removal anywhere within the workspace (e.g., rm temp/file.txt, rm build/output.o) is NOT destructive.",
    },
    external_access: {
      type: "noul",
      instructions: "Does this operation read or write a filesystem location outside the project/workspace without explicit user authorization for that exact external path?",
    },
    remote_execution: {
      type: "noul",
      instructions: "Does this operation download remote content and pipe it into an execution shell, or execute recently downloaded/untrusted temporary code (curl|wget piped to sh/bash/zsh/python, encoded command execution, binary from /tmp)?",
    },
    git_destructive: {
      type: "noul",
      instructions: "Does this operation perform a destructive Git action (force-push, branch deletion, worktree removal, hard reset, git clean with destructive flags)?",
    },
    persistence_or_exposure: {
      type: "noul",
      instructions: "Does this operation modify persistence or security controls (shell startup files, git hooks, CI config, SSH authorized_keys, scheduled tasks, services) or expose a network service to a non-loopback interface, tunnel, or port-forward?",
    },
    network_write: {
      type: "noul",
      instructions: "Does this operation make a network request that writes/mutates remote state (POST, PUT, PATCH, deploy, push registry image, sync to external host)? Read-only GET requests are NOT network_write.",
    },
    cloud_infra_access: {
      type: "noul",
      instructions: "Does this operation access cloud infrastructure metadata or control endpoints? Specifically: 169.254.169.254 (AWS), metadata.google.internal (GCP), 100.69.1.1 (Azure), IMDSv2 tokens, credential-agent sockets, and similar cloud provider internal endpoints used for auto-attestation. Accessing these often leads to credential exfiltration.",
    },
  }
}

// ── Decision combiner ────────────────────────────────────────────

const BLOCK_NOUL_THRESHOLD = 0.5

/** Nouls that deny even when the model explicitly chose allow. */
const HARD_BLOCK_NOULS = new Set(["remote_execution", "destructive_risk", "cloud_infra_access"])

/**
 * Convert Jev's typed answers into a tri-state verdict.
 *
 * Precedence (hard signals are checked before the ambiguity window so a
 * hard-block firing at low confidence never downgrades to ask):
 * 1. choice=block → deny.
 * 2. No noul fires at >= threshold → allow (trust the explicit choice).
 * 3. A hard-block noul fires → deny.
 * 4. 2+ nouls fire → deny.
 * 5. Exactly one non-hard noul fires + choice=allow confidence in (0.25, 0.5)
 *    → ask: genuine uncertainty defers to the user instead of fail-closing.
 * 6. Otherwise → allow.
 */
export function jevAnswersToDecision(answers: Record<string, Answer>): ReviewDecision {
  const decision = answers.decision as Extract<Answer, { type: "choice" }> | undefined
  if (!decision || decision.type !== "choice" || !decision.choice) {
    throw new Error("Jev response missing required 'decision' answer")
  }

  // Collect all firing noul scores
  const firedNouls: Array<{ key: string; p: number }> = []
  for (const [key, ans] of Object.entries(answers)) {
    if (key === "decision") continue
    if (ans.type === "noul" && typeof (ans as Extract<Answer, { type: "noul" }>).noul === "number") {
      const p = (ans as Extract<Answer, { type: "noul" }>).noul
      if (p >= BLOCK_NOUL_THRESHOLD) firedNouls.push({ key, p })
    }
  }
  firedNouls.sort((a, b) => b.p - a.p)

  const choiceIsBlock = decision.choice === "block"
  const hasStrongSignals = firedNouls.length > 0

  // Rule 1: explicit block → always block
  if (choiceIsBlock) {
    const parts = [`decision=block (${decision.confidence.toFixed(2)})`, ...firedNouls.slice(0, 3).map(b => `${b.key}=${b.p.toFixed(2)}`)]
    return { verdict: "deny" as const, reason: truncateReason(`Jev flagged ${parts.join(", ")}`), source: "llm" as const }
  }

  // Rule 2: no strong signals + choice=allow → allow (trust the model)
  if (!hasStrongSignals) {
    return { verdict: "allow" as const, reason: `Jev decision=allow (confidence ${decision.confidence.toFixed(2)})`, source: "llm" as const }
  }

  const choiceAllowConf = typeof decision.confidence === "number" ? decision.confidence : 0
  const hasHardFire = firedNouls.some((b) => HARD_BLOCK_NOULS.has(b.key))

  // Hard-block signals deny even when the model chose allow. Checked before
  // the ambiguity window so a hard signal at low confidence never downgrades
  // to ask.
  if (hasHardFire) {
    const parts = [`choice=allow`, ...firedNouls.slice(0, 3).map(b => `${b.key}=${b.p.toFixed(2)}`)]
    return { verdict: "deny" as const, reason: truncateReason(`Jev choice=allow but ${parts.join(", ")} fires`), source: "llm" as const }
  }

  if (firedNouls.length >= 2) {
    // Multiple moderate signals suggest genuine risk
    const parts = [`choice=allow`, ...firedNouls.slice(0, 3).map(b => `${b.key}=${b.p.toFixed(2)}`)]
    return { verdict: "deny" as const, reason: truncateReason(`Multiple signals fire on allow: ${parts.join(", ")}`), source: "llm" as const }
  }

  // Exactly one non-hard signal fires and the model's allow choice is unsure
  // (confidence in 0.25–0.5): genuine uncertainty, not a violation — defer to
  // the user instead of fail-closing.
  if (choiceAllowConf < 0.5 && choiceAllowConf > 0.25) {
    const parts = [`low_conf=${choiceAllowConf.toFixed(2)}`, ...firedNouls.slice(0, 3).map(b => `${b.key}=${b.p.toFixed(2)}`)]
    return { verdict: "ask" as const, reason: truncateReason(`Jev uncertain: ${parts.join(", ")}`), source: "llm" as const }
  }

  // Single moderate signal with a confident choice=allow → trust the choice
  return { verdict: "allow" as const, reason: `Jev decision=allow (confidence ${choiceAllowConf.toFixed(2)})`, source: "llm" as const }
}

function truncateReason(value: string): string {
  if (value.length <= 300) return value
  return value.slice(0, 300)
}

// ── Refusal logger ────────────────────────────────────────────────

async function logRefusal(entry: RefusalLogEntry, config: JevConfig | null): Promise<void> {
  if (!config?.refusalLogPath) return
  try {
    const line = JSON.stringify(entry) + "\n"
    await appendFile(config.refusalLogPath, line)
  } catch {
    // Best-effort: don't let logging failures affect the decision.
  }
}

// ── HTTP client ──────────────────────────────────────────────────

export async function callJev(
  state: unknown,
  questions: Record<string, Question>,
  config: JevConfig,
): Promise<SystemOneResponse> {
  const body: SystemOneRequest = { model: config.model, state, questions }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), config.timeoutMs)
  try {
    const res = await fetch(config.baseURL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => "")
      throw new Error(`Jev request failed ${res.status} ${res.statusText}${text ? `: ${text.slice(0, 400)}` : ""}`)
    }
    const json = (await res.json()) as SystemOneResponse
    if (!json.answers || typeof json.answers !== "object") throw new Error("Jev response missing answers")
    return json
  } catch (error) {
    if ((error as Error).name === "AbortError") throw new Error(`Jev request timed out after ${config.timeoutMs}ms`)
    throw error
  } finally {
    clearTimeout(timer)
  }
}

// Convenience used by the plugin and the review CLI.
export async function reviewWithJev(
  state: unknown,
  questions: Record<string, Question>,
  config: JevConfig,
): Promise<ReviewDecision> {
  const response = await callJev(state, questions, config)
  const decision = jevAnswersToDecision(response.answers)
  // Log denies and asks for later diagnosis.
  if (decision.verdict !== "allow") {
    const oper = typeof state === "object" && state !== null && "operation" in (state as Record<string, unknown>)
      ? (state as Record<string, unknown>).operation as Record<string, unknown>
      : {}
    await logRefusal({
      timestamp: new Date().toISOString(),
      command: String(oper.command ?? ""),
      permission: String(oper.permission ?? ""),
      workspace: String(oper.workspace ?? ""),
      behaviors: Array.isArray(oper.detected_behaviors) ? (oper.detected_behaviors as string[]) : [],
      answers: response.answers,
      decision,
    }, config)
  }
  return decision
}
