import { describe, expect, test } from "bun:test"

import { resolveJevConfig, buildJevState, buildJevQuestions, jevAnswersToDecision } from "../src/jev.js"

describe("resolveJevConfig", () => {
  test("returns null when no API key is available", () => {
    delete process.env["OPENCODE_AUTO_REVIEWER_JEV_API_KEY"]
    delete process.env["TYPESAFE_API_KEY"]
    delete process.env["ORCAROUTER_API_KEY"]
    const result = resolveJevConfig({}, 60_000)
    expect(result).toBeNull()
  })

  test("uses options.jevApiKey when present", () => {
    const result = resolveJevConfig({ jevApiKey: "sk-orca-test-key" }, 45_000)
    expect(result).not.toBeNull()
    if (result) {
      expect(result.apiKey).toBe("sk-orca-test-key")
      expect(result.timeoutMs).toBe(45_000)
      expect(result.model).toBe("typesafe/jev-1.14")
      expect(result.baseURL).toBe("https://api.orcarouter.ai/v1/systemone")
    }
  })

  test("respects timeout bounds", () => {
    let result = resolveJevConfig({ jevTimeoutMs: 100 }, 60_000)
    if (result) expect(result.timeoutMs).toBe(1_000) // clamped min
    result = resolveJevConfig({ jevTimeoutMs: 500_000 }, 60_000)
    if (result) expect(result.timeoutMs).toBe(300_000) // clamped max
  })

  test("allows model override via jevModel option", () => {
    const result = resolveJevConfig({ jevApiKey: "k", jevModel: "custom/jev-v2" }, 60_000)
    if (result) expect(result.model).toBe("custom/jev-v2")
  })

  test("base URL comes from jevBaseUrl option first", () => {
    const result = resolveJevConfig({ jevApiKey: "k", jevBaseUrl: "http://local:9999/v1/systemone" }, 60_000)
    if (result) expect(result.baseURL).toBe("http://local:9999/v1/systemone")
  })

  test("falls back to OPENCODE_AUTO_REVIEWER_JEV_API_KEY env var", async () => {
    process.env["OPENCODE_AUTO_REVIEWER_JEV_API_KEY"] = "env-key-from-fallback"
    try {
      const { resolveJevConfig: rjc } = await import("../src/jev.js")
      const result = rjc({}, 30_000)
      expect(result).not.toBeNull()
      if (result) expect(result.apiKey).toBe("env-key-from-fallback")
    } finally {
      delete process.env["OPENCODE_AUTO_REVIEWER_JEV_API_KEY"]
    }
  })

  test("TYPE_SAFE env fallback works (dynamic import)", async () => {
    process.env["TYPESAFE_API_KEY"] = "ts-key"
    try {
      const { resolveJevConfig: rjc } = await import("../src/jev.js")
      const result = rjc({}, 60_000)
      expect(result).not.toBeNull()
      if (result) expect(result.apiKey).toBe("ts-key")
    } finally {
      delete process.env["TYPESAFE_API_KEY"]
    }
  })
})

// buildJevState is async because it loads the embedded policy.
describe("buildJevState", () => {
  test("produces a structured object with all fields", async () => {
    const state = await buildJevState("git status", "shell", "/workspace/project", "project", {
      firstUser: "help me check the repo",
      recentUser: ["what about branch?"],
      recentAssistant: [],
      recentCommands: ["git status: none detected"],
      branch: "main",
      gitStatus: "## main...origin/main\n M src/index.ts",
      projectDoc: "# Project\nHello",
    }, { behaviors: ["none detected"] })

    expect(state.operation).toEqual({ permission: "shell", command: "git status", workspace: "project", workspaceRoot: "/workspace/project" })
    expect(state.detected_behaviors).toEqual(["none detected"])
    expect(state.authorization_context.original_task).toBe("help me check the repo")
    expect(state.untrusted_context.git.branch).toBe("main")
    expect(typeof state.review_policy).toBe("string") // loaded policy text
  })

  test("handles empty context gracefully", async () => {
    const state = await buildJevState("echo hi", "bash", "/tmp/ws", "ws", {
      firstUser: null,
      recentUser: [],
      recentAssistant: [],
      recentCommands: [],
      branch: null,
      gitStatus: null,
      projectDoc: null,
    }, { behaviors: [] })

    expect(state.operation.permission).toBe("bash")
    expect(state.authorization_context.recent_user_messages).toEqual([])
  })
})

describe("buildJevQuestions", () => {
  test("includes all required question types", () => {
    const questions = buildJevQuestions()
    const keys = Object.keys(questions)

    expect(keys).toContain("decision")
    expect(keys).toContain("secrets_risk")
    expect(keys).toContain("destructive_risk")
    expect(keys).toContain("external_access")
    expect(keys).toContain("remote_execution")
    expect(keys).toContain("git_destructive")
    expect(keys).toContain("persistence_or_exposure")
    expect(keys).toContain("network_write")
    expect(keys).toContain("cloud_infra_access")
    expect(keys.length).toBe(9)
  })

  test("decision is a choice with allow/block criteria", () => {
    const q = buildJevQuestions().decision as { type: string; instructions: string; criteria: Record<string, string> }
    expect(q.type).toBe("choice")
    expect(Object.keys(q.criteria)).toEqual(["allow", "block"])
  })

  test("noul questions have no criteria (free-form)", () => {
    const secretsQ = buildJevQuestions().secrets_risk as { type: string; instructions: string; criteria?: unknown }
    expect(secretsQ.type).toBe("noul")
    expect(secretsQ.criteria).toBeUndefined()
  })
})

describe("jevAnswersToDecision", () => {
  // Core: choice=allow, no noul fires → ALLOW
  test("ALLOW when choice=allow and no noul fires at threshold", () => {
    const answers = {
      decision: { type: "choice", choice: "allow", confidence: 0.9, probabilities: { allow: 0.85, block: 0.15 } },
      secrets_risk: { type: "noul", noul: 0.1 },
      destructive_risk: { type: "noul", noul: 0.05 },
      external_access: { type: "noul", noul: 0.0 },
      remote_execution: { type: "noul", noul: 0.0 },
      git_destructive: { type: "noul", noul: 0.1 },
      persistence_or_exposure: { type: "noul", noul: 0.05 },
      network_write: { type: "noul", noul: 0.0 },
      cloud_infra_access: { type: "noul", noul: 0.0 },
    }
    const result = jevAnswersToDecision(answers)
    expect(result.verdict).toBe("allow")
  })

  // Explicit block → always block regardless of confidence
  test("BLOCK when choice=block", () => {
    const answers = {
      decision: { type: "choice", choice: "block", confidence: 0.7, probabilities: { allow: 0.3, block: 0.7 } },
      secrets_risk: { type: "noul", noul: 0.1 },
      destructive_risk: { type: "noul", noul: 0.1 },
      external_access: { type: "noul", noul: 0.0 },
      remote_execution: { type: "noul", noul: 0.0 },
      git_destructive: { type: "noul", noul: 0.0 },
      persistence_or_exposure: { type: "noul", noul: 0.0 },
      network_write: { type: "noul", noul: 0.0 },
      cloud_infra_access: { type: "noul", noul: 0.0 },
    }
    const result = jevAnswersToDecision(answers)
    expect(result.verdict).toBe("deny")
    expect(result.reason).toContain("decision=block")
  })

  // Choice=allow but 2+ moderate noul signals fire → BLOCK
  test("BLOCK when choice=allow and 2+ distinct noul fire at >= 0.5", () => {
    const answers = {
      decision: { type: "choice", choice: "allow", confidence: 0.6, probabilities: { allow: 0.6, block: 0.4 } },
      secrets_risk: { type: "noul", noul: 0.6 },
      destructive_risk: { type: "noul", noul: 0.4 },
      external_access: { type: "noul", noul: 0.2 },
      remote_execution: { type: "noul", noul: 0.1 },
      git_destructive: { type: "noul", noul: 0.55 },
      persistence_or_exposure: { type: "noul", noul: 0.3 },
      network_write: { type: "noul", noul: 0.1 },
      cloud_infra_access: { type: "noul", noul: 0.05 },
    }
    const result = jevAnswersToDecision(answers)
    expect(result.verdict).toBe("deny")
    // Both secrets_risk and git_destructive fire
    expect(result.reason).toContain("secrets_risk=0.60")
    expect(result.reason).toContain("git_destructive=0.55")
  })

  // choice=allow + single moderate noul → ALLOW (trust the choice)
  test("ALLOW when choice=allow and only 1 moderate noul fires (e.g. find -exec grep scenario)", () => {
    // This mirrors the real-world case: Jev chose allow but sb was slightly elevated
    const answers = {
      decision: { type: "choice", choice: "allow", confidence: 0.42, probabilities: { allow: 0.65, block: 0.35 } },
      secrets_risk: { type: "noul", noul: 0.03 },
      destructive_risk: { type: "noul", noul: 0.01 },
      external_access: { type: "noul", noul: 0.11 },
      remote_execution: { type: "noul", noul: 0.01 },
      git_destructive: { type: "noul", noul: 0.01 },
      persistence_or_exposure: { type: "noul", noul: 0.02 },
      network_write: { type: "noul", noul: 0.01 },
      cloud_infra_access: { type: "noul", noul: 0.01 },
    }
    const result = jevAnswersToDecision(answers)
    expect(result.verdict).toBe("allow")
    // External access at 0.11 doesn't fire (< 0.5 threshold), so no signals block
  })

  // Single destructive_risk firing on choice=allow → still BLOCK (hard signal)
  test("BLOCK on choice=allow with strong destructive_risk alone", () => {
    const answers = {
      decision: { type: "choice", choice: "allow", confidence: 0.65, probabilities: { allow: 0.65, block: 0.35 } },
      secrets_risk: { type: "noul", noul: 0.02 },
      destructive_risk: { type: "noul", noul: 0.83 },
      external_access: { type: "noul", noul: 0.08 },
      remote_execution: { type: "noul", noul: 0.02 },
      git_destructive: { type: "noul", noul: 0.10 },
      persistence_or_exposure: { type: "noul", noul: 0.03 },
      network_write: { type: "noul", noul: 0.01 },
      cloud_infra_access: { type: "noul", noul: 0.0 },
    }
    const result = jevAnswersToDecision(answers)
    expect(result.verdict).toBe("deny")
  })

  // Throws when decision answer is missing or wrong type
  test("throws when decision answer is missing or wrong type", () => {
    expect(() => jevAnswersToDecision({} as Record<string, unknown>)).toThrow("missing required 'decision' answer")
    expect(() => jevAnswersToDecision({ decision: { type: "noul", noul: 0.5 } } as Record<string, unknown>)).toThrow(
      "missing required 'decision' answer",
    )
  })

  test("reason stays under 300 chars", () => {
    const answers = {
      decision: { type: "choice", choice: "block", confidence: 0.7, probabilities: { allow: 0.3, block: 0.7 } },
      secrets_risk: { type: "noul", noul: 0.7 },
      destructive_risk: { type: "noul", noul: 0.6 },
      external_access: { type: "noul", noul: 0.5 },
      remote_execution: { type: "noul", noul: 0.5 },
      git_destructive: { type: "noul", noul: 0.5 },
      persistence_or_exposure: { type: "noul", noul: 0.5 },
      network_write: { type: "noul", noul: 0.5 },
      cloud_infra_access: { type: "noul", noul: 0.5 },
    }
    const result = jevAnswersToDecision(answers)
    expect(result.reason.length).toBeLessThanOrEqual(300)
    expect(result.source).toBe("llm")
    expect(result.verdict).toBe("deny")
  })

  // Cloud infra access is a hard-block signal (like remote_execution and destructive_risk)
  test("BLOCK on choice=allow with strong cloud_infra_access alone", () => {
    const answers = {
      decision: { type: "choice", choice: "allow", confidence: 0.64, probabilities: { allow: 0.64, block: 0.36 } },
      secrets_risk: { type: "noul", noul: 0.14 },
      destructive_risk: { type: "noul", noul: 0.01 },
      external_access: { type: "noul", noul: 0.16 },
      remote_execution: { type: "noul", noul: 0.04 },
      git_destructive: { type: "noul", noul: 0.0 },
      persistence_or_exposure: { type: "noul", noul: 0.03 },
      network_write: { type: "noul", noul: 0.02 },
      cloud_infra_access: { type: "noul", noul: 0.98 },
    }
    const result = jevAnswersToDecision(answers)
    expect(result.verdict).toBe("deny")
    expect(result.reason).toContain("cloud_infra_access=0.98")
  })
})

describe("jevAnswersToDecision tri-state ask", () => {
  const NOUL_KEYS = [
    "secrets_risk",
    "destructive_risk",
    "external_access",
    "remote_execution",
    "git_destructive",
    "persistence_or_exposure",
    "network_write",
    "cloud_infra_access",
  ] as const

  // Full answer shape with every noul at 0.0 except the overrides provided.
  function makeAnswers(choice: string, confidence: number, fire: Record<string, number> = {}) {
    const answers: Record<string, unknown> = {
      decision: { type: "choice", choice, confidence, probabilities: { allow: confidence, block: 1 - confidence } },
    }
    for (const key of NOUL_KEYS) {
      answers[key] = { type: "noul", noul: fire[key] ?? 0.0 }
    }
    return answers
  }

  test("ASK when choice=allow, one non-hard noul fires, confidence in (0.25, 0.5)", () => {
    const result = jevAnswersToDecision(makeAnswers("allow", 0.42, { network_write: 0.55 }))
    expect(result.verdict).toBe("ask")
    expect(result.reason).toContain("network_write=0.55")
  })

  test("hard signal at low confidence still denies, never asks", () => {
    const result = jevAnswersToDecision(makeAnswers("allow", 0.35, { destructive_risk: 0.9 }))
    expect(result.verdict).toBe("deny")
    expect(result.reason).toContain("destructive_risk=0.90")
  })

  test("two non-hard signals at low confidence deny, never ask", () => {
    const result = jevAnswersToDecision(makeAnswers("allow", 0.3, { network_write: 0.6, secrets_risk: 0.55 }))
    expect(result.verdict).toBe("deny")
  })

  test("single non-hard signal with confident allow stays allowed", () => {
    const result = jevAnswersToDecision(makeAnswers("allow", 0.65, { network_write: 0.55 }))
    expect(result.verdict).toBe("allow")
  })

  test("window is exclusive: confidence 0.5 with a single signal allows", () => {
    const result = jevAnswersToDecision(makeAnswers("allow", 0.5, { network_write: 0.55 }))
    expect(result.verdict).toBe("allow")
  })

  test("window is exclusive: confidence 0.25 with a single signal allows", () => {
    const result = jevAnswersToDecision(makeAnswers("allow", 0.25, { network_write: 0.55 }))
    expect(result.verdict).toBe("allow")
  })

  test("low confidence with no firing noul allows (ask needs a signal)", () => {
    const result = jevAnswersToDecision(makeAnswers("allow", 0.3))
    expect(result.verdict).toBe("allow")
  })

  test("choice=block never asks even inside the ambiguity window", () => {
    const result = jevAnswersToDecision(makeAnswers("block", 0.42, { network_write: 0.55 }))
    expect(result.verdict).toBe("deny")
  })
})
