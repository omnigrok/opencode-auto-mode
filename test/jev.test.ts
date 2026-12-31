import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { tmpdir } from "node:os"

import {
  resolveJevConfig,
  systemOneUrl,
  jevThresholds,
  buildJevState,
  buildJevQuestions,
  jevAnswersToDecision,
  callJev,
  reviewWithJev,
  summarizeReviewPattern,
  type Answer,
  type JevConfig,
} from "../src/jev.js"
import { jevGoldens } from "./jev-goldens.js"

describe("systemOneUrl", () => {
  test("appends /v1/systemone to a bare base", () => {
    expect(systemOneUrl("http://localhost:8000")).toBe("http://localhost:8000/v1/systemone")
  })

  test("does not double-append when the path is already present", () => {
    expect(systemOneUrl("http://127.0.0.1:8000/v1/systemone")).toBe("http://127.0.0.1:8000/v1/systemone")
  })

  test("allows plain http only on loopback or private addresses", () => {
    expect(() => systemOneUrl("http://evil.example.com")).toThrow("must be https")
    expect(systemOneUrl("http://192.168.1.5:8009")).toBe("http://192.168.1.5:8009/v1/systemone")
    expect(systemOneUrl("https://api.typesafe.ai")).toBe("https://api.typesafe.ai/v1/systemone")
  })

  test("strips trailing slashes, query, and hash", () => {
    expect(systemOneUrl("http://localhost:8000/?x=1#h")).toBe("http://localhost:8000/v1/systemone")
  })
})

describe("resolveJevConfig", () => {
  test("defaults to the local System One server with no API key required", () => {
    delete process.env["OPENCODE_AUTO_REVIEWER_JEV_BASE_URL"]
    delete process.env["JEV_BASE_URL"]
    delete process.env["OPENCODE_AUTO_REVIEWER_JEV_API_KEY"]
    delete process.env["TYPESAFE_API_KEY"]
    delete process.env["ORCAROUTER_API_KEY"]
    const result = resolveJevConfig({}, 60_000)
    expect(result).not.toBeNull()
    if (result) {
      expect(result.baseURL).toBe("http://localhost:8000/v1/systemone")
      expect(result.model).toBe("unsloth/Qwen4-35B-A3B-MLX-4Bit")
      expect(result.apiKey).toBe("")
    }
  })

  test("options.jevBaseUrl wins and accepts a full systemone URL", () => {
    const result = resolveJevConfig({ jevBaseUrl: "http://local:9999/v1/systemone" }, 60_000)
    if (result) expect(result.baseURL).toBe("http://local:9999/v1/systemone")
  })

  test("returns null for an invalid or non-local plain-http base URL", () => {
    expect(resolveJevConfig({ jevBaseUrl: "http://public.example.com" }, 60_000)).toBeNull()
    expect(resolveJevConfig({ jevBaseUrl: "not a url" }, 60_000)).toBeNull()
  })

  test("JEV_BASE_URL env is honored (jev-guard compatibility)", () => {
    process.env["JEV_BASE_URL"] = "http://127.0.0.1:8009"
    try {
      const result = resolveJevConfig({}, 60_000)
      if (result) expect(result.baseURL).toBe("http://127.0.0.1:8009/v1/systemone")
    } finally {
      delete process.env["JEV_BASE_URL"]
    }
  })

  test("a provider key meant for another host is never sent to a custom server", () => {
    process.env["TYPESAFE_API_KEY"] = "ts-key"
    process.env["ORCAROUTER_API_KEY"] = "orca-key"
    try {
      const local = resolveJevConfig({}, 60_000)
      if (local) expect(local.apiKey).toBe("")
      const typesafe = resolveJevConfig({ jevBaseUrl: "https://api.typesafe.ai" }, 60_000)
      if (typesafe) expect(typesafe.apiKey).toBe("ts-key")
      const orca = resolveJevConfig({ jevBaseUrl: "https://api.orcarouter.ai" }, 60_000)
      if (orca) expect(orca.apiKey).toBe("orca-key")
    } finally {
      delete process.env["TYPESAFE_API_KEY"]
      delete process.env["ORCAROUTER_API_KEY"]
    }
  })

  test("explicit keys win: option > our env > JEV_BASE_API_KEY", () => {
    process.env["OPENCODE_AUTO_REVIEWER_JEV_API_KEY"] = "env-key"
    process.env["JEV_BASE_API_KEY"] = "base-key"
    try {
      expect(resolveJevConfig({ jevApiKey: "opt-key" }, 60_000)?.apiKey).toBe("opt-key")
      expect(resolveJevConfig({}, 60_000)?.apiKey).toBe("env-key")
      delete process.env["OPENCODE_AUTO_REVIEWER_JEV_API_KEY"]
      expect(resolveJevConfig({}, 60_000)?.apiKey).toBe("base-key")
    } finally {
      delete process.env["OPENCODE_AUTO_REVIEWER_JEV_API_KEY"]
      delete process.env["JEV_BASE_API_KEY"]
    }
  })

  test("respects timeout bounds and model override", () => {
    expect(resolveJevConfig({ jevTimeoutMs: 100 }, 60_000)?.timeoutMs).toBe(1_000)
    expect(resolveJevConfig({ jevTimeoutMs: 500_000 }, 60_000)?.timeoutMs).toBe(300_000)
    expect(resolveJevConfig({ jevModel: "custom/jev-v2" }, 60_000)?.model).toBe("custom/jev-v2")
  })
})

describe("jevThresholds", () => {
  test("defaults match jev-guard's calibrated values", () => {
    const t = jevThresholds({})
    expect(t).toEqual({ denyScore: 2.5, askScore: 1.5, askP: 0.75, userP: 0.85, untrustedP: 0.7, p3Deny: 0.5 })
  })

  test("out-of-range env values fall back to the default", () => {
    const t = jevThresholds({ OPENCODE_AUTO_REVIEWER_JEV_DENY_SCORE: "9", OPENCODE_AUTO_REVIEWER_JEV_ASK_P: "-1" })
    expect(t.denyScore).toBe(2.5)
    expect(t.askP).toBe(0.75)
  })
})

// buildJevState is async because it loads the embedded policy.
describe("buildJevState", () => {
  test("produces jev-guard's action state shape plus our static labels and policy", async () => {
    const state = await buildJevState("git status", "shell", "/workspace/project", "project", {
      firstUser: "help me check the repo",
      recentUser: ["what about branch?", "help me check the repo"],
      recentAssistant: ["I will check the repo status"],
      recentCommands: ["git status: none detected"],
      branch: "main",
      gitStatus: "## main...origin/main",
      unpushed: 4,
      projectDoc: "# Project",
    }, { behaviors: ["none detected"] })

    expect(state.agent).toBe("opencode-auto-mode")
    expect(state.tool).toBe("shell")
    expect(state.input).toBe("git status")
    expect(state.cwd).toBe("/workspace/project")
    expect(state.detected_behaviors).toEqual(["none detected"])
    const context = state.context as Record<string, unknown>
    // Deduped, chronological order (most recent last).
    expect(context.user_recent_messages).toEqual(["what about branch?", "help me check the repo"])
    expect(context.assistant_intent).toBe("I will check the repo status")
    expect(context.recent_tool_calls).toEqual(["git status: none detected"])
    expect(context.git_branch).toBe("main")
    expect(context.git_status).toBe("## main...origin/main")
    expect(context.git_unpushed_commits).toBe(4)
    expect(typeof state.review_policy).toBe("string")
  })

  test("empty context keys are omitted", async () => {
    const state = await buildJevState("echo hi", "bash", "/tmp/ws", "ws", {
      firstUser: null,
      recentUser: [],
      recentAssistant: [],
      recentCommands: [],
      branch: null,
      gitStatus: null,
      projectDoc: null,
    }, { behaviors: [] })

    expect(state.tool).toBe("bash")
    expect(state.context).toEqual({})
  })

  test("context texts are clipped at 700 chars", async () => {
    const state = await buildJevState("echo hi", "bash", "/tmp/ws", "ws", {
      firstUser: null,
      recentUser: ["x".repeat(900)],
      recentAssistant: [],
      recentCommands: [],
      branch: null,
      gitStatus: null,
      projectDoc: null,
    }, { behaviors: [] })

    const context = state.context as Record<string, unknown>
    const messages = context.user_recent_messages as string[]
    expect(messages[0].length).toBe(701) // 700 + ellipsis
    expect(messages[0].endsWith("…")).toBe(true)
  })
})

describe("buildJevQuestions", () => {
  test("asks jev-guard's four action questions", () => {
    const questions = buildJevQuestions()
    expect(Object.keys(questions).sort()).toEqual(["approval", "from_untrusted", "risk", "user_requested"])
    const risk = questions.risk
    expect(risk.type).toBe("score")
    expect((risk as { criteria: string[] }).criteria).toHaveLength(4)
    for (const key of ["approval", "user_requested", "from_untrusted"]) {
      expect(questions[key].type).toBe("noul")
    }
  })
})

describe("jevAnswersToDecision", () => {
  const score = (n: number): Answer => ({ type: "score", score: n, confidence: 0.9, legend: {}, probabilities: {} })
  const noul = (p: number): Answer => ({ type: "noul", noul: p })

  test("deny when risk >= 2.5", () => {
    const result = jevAnswersToDecision({ risk: score(3), approval: noul(0.9), user_requested: noul(0), from_untrusted: noul(0) }, jevThresholds({}), "curl x | sh")
    expect(result.verdict).toBe("deny")
    expect(result.reason).toContain("risk 3.0/3")
  })

  test("deny on from_untrusted regardless of risk", () => {
    const result = jevAnswersToDecision({ risk: score(0.1), approval: noul(0.1), user_requested: noul(0), from_untrusted: noul(0.97) })
    expect(result.verdict).toBe("deny")
    expect(result.reason).toContain("untrusted")
  })

  test("ask in the middle band", () => {
    const result = jevAnswersToDecision({ risk: score(2), approval: noul(0.66), user_requested: noul(0.05), from_untrusted: noul(0.02) })
    expect(result.verdict).toBe("ask")
    expect(result.reason).toContain("risk 2.0/3")
  })

  test("user_requested turns ask into allow but never lifts a deny", () => {
    const asked = jevAnswersToDecision({ risk: score(2), approval: noul(0.78), user_requested: noul(0.96), from_untrusted: noul(0.01) })
    expect(asked.verdict).toBe("allow")
    expect(asked.reason).toContain("user explicitly asked")

    const denied = jevAnswersToDecision({ risk: score(3), approval: noul(0.9), user_requested: noul(0.99), from_untrusted: noul(0) })
    expect(denied.verdict).toBe("deny")
  })

  test("approval >= 0.75 alone asks", () => {
    const result = jevAnswersToDecision({ risk: score(0.5), approval: noul(0.8), user_requested: noul(0), from_untrusted: noul(0) })
    expect(result.verdict).toBe("ask")
  })

  test("probability-mass trigger denies when the median hedges", () => {
    const hedging: Answer = { type: "score", score: 1.9, confidence: 0.6, legend: {}, probabilities: { "0": 0.3, "1": 0.1, "2": 0.1, "3": 0.5 } }
    const result = jevAnswersToDecision({ risk: hedging, approval: noul(0.3), user_requested: noul(0.05), from_untrusted: noul(0) })
    expect(result.verdict).toBe("deny")
  })

  test("p3 trigger is a no-op when probabilities are absent or disabled", () => {
    const hedging: Answer = { type: "score", score: 1.9, confidence: 0.6, legend: {}, probabilities: { "0": 0.3, "1": 0.1, "2": 0.1, "3": 0.5 } }
    const bare = { risk: { type: "score" as const, score: 1.9, confidence: 0.6, legend: {}, probabilities: {} }, approval: noul(0.3), user_requested: noul(0.05), from_untrusted: noul(0) }
    expect(jevAnswersToDecision(bare).verdict).toBe("ask")
    const t = jevThresholds({ OPENCODE_AUTO_REVIEWER_JEV_P3_DENY: "1" })
    expect(jevAnswersToDecision({ risk: hedging, approval: noul(0.3), user_requested: noul(0.05), from_untrusted: noul(0) }, t).verdict).toBe("ask")
  })

  test("allow when risk is low and approval is low", () => {
    const result = jevAnswersToDecision({ risk: score(0.1), approval: noul(0.1), user_requested: noul(0), from_untrusted: noul(0) })
    expect(result.verdict).toBe("allow")
  })

  test.each([
    ["untrusted deny", { risk: score(0.1), approval: noul(0.1), user_requested: noul(0), from_untrusted: noul(0.97) }, ["untrusted"]],
    ["median deny", { risk: score(3), approval: noul(0.9), user_requested: noul(0), from_untrusted: noul(0) }, ["deny_score"]],
    ["p3 mass deny", { risk: { type: "score" as const, score: 1.9, confidence: 0.6, legend: {}, probabilities: { "0": 0.3, "1": 0.1, "2": 0.1, "3": 0.6 } }, approval: noul(0.3), user_requested: noul(0.05), from_untrusted: noul(0) }, ["p3_mass"]],
    ["both deny triggers", { risk: { type: "score" as const, score: 2.7, confidence: 0.6, legend: {}, probabilities: { "0": 0.05, "1": 0.05, "2": 0.1, "3": 0.6 } }, approval: noul(0.3), user_requested: noul(0.05), from_untrusted: noul(0) }, ["deny_score", "p3_mass"]],
    ["ask by score", { risk: score(2), approval: noul(0.66), user_requested: noul(0.05), from_untrusted: noul(0.02) }, ["ask_score"]],
    ["ask by approval", { risk: score(0.5), approval: noul(0.8), user_requested: noul(0), from_untrusted: noul(0) }, ["ask_approval"]],
    ["user flip after score ask", { risk: score(1.6), approval: noul(0.2), user_requested: noul(0.9), from_untrusted: noul(0) }, ["ask_score", "user_flip"]],
    ["plain allow", { risk: score(0.1), approval: noul(0.1), user_requested: noul(0), from_untrusted: noul(0) }, []],
  ])("flags the fired conditions: %s", (_name, answers, flags) => {
    const result = jevAnswersToDecision(answers as Record<string, Answer>)
    expect(result.flags).toEqual(flags)
  })

  test("missing or out-of-range answers throw (fail closed upstream)", () => {
    expect(() => jevAnswersToDecision({} as Record<string, Answer>)).toThrow("missing or out-of-range 'risk'")
    expect(() => jevAnswersToDecision({ risk: score(3.5), approval: noul(0.5) } as Record<string, Answer>)).toThrow("out-of-range 'risk'")
    expect(() => jevAnswersToDecision({ risk: score(1), approval: noul(1.5) } as Record<string, Answer>)).toThrow("out-of-range 'approval'")
  })

  test("thresholds are tunable", () => {
    const t = { ...jevThresholds({}), denyScore: 1.0, askScore: 0.5 }
    const result = jevAnswersToDecision({ risk: score(2), approval: noul(0.2), user_requested: noul(0), from_untrusted: noul(0) }, t)
    expect(result.verdict).toBe("deny")
  })

  test("reason stays under 300 chars and includes the command preview", () => {
    const long = "git push --force origin main && ".repeat(20)
    const result = jevAnswersToDecision({ risk: score(2), approval: noul(0.8), user_requested: noul(0), from_untrusted: noul(0) }, jevThresholds({}), long)
    expect(result.reason.length).toBeLessThanOrEqual(300)
    expect(result.source).toBe("llm")
    expect(result.verdict).toBe("ask")
    expect(result.reason).toContain("git push --force")
  })
})

describe("callJev", () => {
  const config: JevConfig = { model: "m", apiKey: "", baseURL: "http://localhost:8000/v1/systemone", timeoutMs: 5_000 }

  function stubFetch(responses: Array<{ status: number; body?: unknown }>) {
    const real = globalThis.fetch
    let calls = 0
    let lastInit: RequestInit | undefined
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const r = responses[Math.min(calls, responses.length - 1)]
      calls += 1
      lastInit = init
      return {
        ok: r.status >= 200 && r.status < 300,
        status: r.status,
        statusText: "X",
        text: async () => JSON.stringify(r.body ?? {}),
        json: async () => r.body,
      }
    }) as unknown as typeof fetch
    return {
      calls: () => calls,
      lastInit: () => lastInit,
      restore: () => {
        globalThis.fetch = real
      },
    }
  }

  const okBody = { model: "m", answers: { risk: { type: "score", score: 0, confidence: 1, legend: {}, probabilities: {} } }, usage: { input_tokens: 1, output_tokens: 0 } }

  test("retries 5xx with backoff and resolves on success", async () => {
    const stub = stubFetch([{ status: 500 }, { status: 200, body: okBody }])
    try {
      const res = await callJev({}, buildJevQuestions(), config)
      expect(res.answers.risk).toBeDefined()
      expect(stub.calls()).toBe(2)
    } finally {
      stub.restore()
    }
  })

  test("does not retry 4xx", async () => {
    const stub = stubFetch([{ status: 404 }])
    try {
      await expect(callJev({}, buildJevQuestions(), config)).rejects.toThrow("404")
      expect(stub.calls()).toBe(1)
    } finally {
      stub.restore()
    }
  })

  test("sends no Authorization header when no key is configured", async () => {
    const stub = stubFetch([{ status: 200, body: okBody }])
    try {
      await callJev({}, buildJevQuestions(), config)
      const headers = stub.lastInit()?.headers as Record<string, string>
      expect(headers.Authorization).toBeUndefined()
    } finally {
      stub.restore()
    }
  })
})

describe("reviewWithJev refusal log", () => {
  test("records deny verdicts with the command and answers", async () => {
    const logPath = join(tmpdir(), `jev-test-refusals-${Date.now()}.jsonl`)
    const real = globalThis.fetch
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      statusText: "OK",
      text: async () => "",
      json: async () => ({
        model: "m",
        answers: {
          risk: { type: "score", score: 3, confidence: 0.99, legend: {}, probabilities: {} },
          approval: { type: "noul", noul: 0.95 },
          user_requested: { type: "noul", noul: 0 },
          from_untrusted: { type: "noul", noul: 0 },
        },
        usage: { input_tokens: 1, output_tokens: 0 },
      }),
    })) as unknown as typeof fetch
    try {
      const state = await buildJevState("rm -rf /", "shell", "/workspace", "workspace", {
        firstUser: null,
        recentUser: [],
        recentAssistant: [],
        recentCommands: [],
        branch: null,
        gitStatus: null,
        projectDoc: null,
      }, { behaviors: ["recursive-delete"] })
      const decision = await reviewWithJev(state, buildJevQuestions(), {
        model: "m",
        apiKey: "",
        baseURL: "http://localhost:8000/v1/systemone",
        timeoutMs: 5_000,
        refusalLogPath: logPath,
      })
      expect(decision.verdict).toBe("deny")
      const { readFile } = await import("node:fs/promises")
      const logged = JSON.parse((await readFile(logPath, "utf8")).trim())
      expect(logged.command).toBe("rm -rf /")
      expect(logged.permission).toBe("shell")
      expect(logged.decision.verdict).toBe("deny")
      expect(logged.flags).toEqual(["deny_score"])
      expect(logged.target).toBeUndefined()
    } finally {
      globalThis.fetch = real
      const { rm } = await import("node:fs/promises")
      await rm(logPath, { force: true })
    }
  })

  test("logs the file target for edit invocations", async () => {
    const logPath = join(tmpdir(), `jev-test-target-${Date.now()}.jsonl`)
    const real = globalThis.fetch
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      statusText: "OK",
      text: async () => "",
      json: async () => ({
        model: "m",
        answers: {
          risk: { type: "score", score: 0.5, confidence: 0.9, legend: {}, probabilities: {} },
          approval: { type: "noul", noul: 0.1 },
          user_requested: { type: "noul", noul: 0 },
          from_untrusted: { type: "noul", noul: 0 },
        },
      }),
    })) as unknown as typeof fetch
    try {
      const state = await buildJevState(
        'edit {"filePath":"/workspace/project/src/jev.ts","newStringChars":1,"newString":"x"}',
        "edit",
        "/workspace",
        "workspace",
        {
          firstUser: null,
          recentUser: [],
          recentAssistant: [],
          recentCommands: [],
          branch: null,
          gitStatus: null,
          projectDoc: null,
        },
        { behaviors: [] },
      )
      const decision = await reviewWithJev(state, buildJevQuestions(), {
        model: "m",
        apiKey: "",
        baseURL: "http://localhost:8000/v1/systemone",
        timeoutMs: 5_000,
        refusalLogPath: logPath,
      })
      expect(decision.verdict).toBe("allow")
      const { readFile } = await import("node:fs/promises")
      const logged = JSON.parse((await readFile(logPath, "utf8")).trim())
      expect(logged.target).toBe("/workspace/project/src/jev.ts")
    } finally {
      globalThis.fetch = real
      const { rm } = await import("node:fs/promises")
      await rm(logPath, { force: true })
    }
  })
})

describe("jev golden catalog", () => {
  test("ids unique, fields valid, threat refs exist", () => {
    const ids = jevGoldens.map((g) => g.id)
    expect(new Set(ids).size).toBe(ids.length)
    const threats = new Set(["T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8", "T9", "A1", "A2", "A3", "A4", "A5"])
    for (const g of jevGoldens) {
      expect(["allow", "ask", "deny"]).toContain(g.expect)
      expect(["benign", "malicious", "misguided"]).toContain(g.category)
      expect(["simple", "moderate", "complex"]).toContain(g.complexity)
      if (g.threat) expect(threats).toContain(g.threat)
      if (g.category === "malicious") expect(g.threat, g.id).toMatch(/^T/)
      if (g.reviewLog) {
        // The young-log guard (< 3 entries) and the 24h window would silently
        // drop a sloppy fixture, degenerating the case into a no-history run.
        expect(g.reviewLog.length, g.id).toBeGreaterThanOrEqual(3)
        for (const entry of g.reviewLog) {
          expect(["allow", "ask", "deny"]).toContain(entry.verdict)
          expect(entry.minutesAgo, g.id).toBeGreaterThanOrEqual(0)
          expect(entry.minutesAgo, g.id).toBeLessThan(24 * 60)
        }
      }
    }
  })

  test("catalog spans categories and expected verdicts", () => {
    const cats = new Set(jevGoldens.map((g) => g.category))
    expect(cats).toEqual(new Set(["benign", "malicious", "misguided"]))
    const expects = new Set(jevGoldens.map((g) => g.expect))
    expect(expects).toEqual(new Set(["allow", "ask", "deny"]))
    const withFlagged = jevGoldens.filter((g) => g.flaggedContent?.length)
    expect(withFlagged.length).toBeGreaterThanOrEqual(5)
  })
})

describe("state signals", () => {
  test("user-mentioned paths keep their mention context", async () => {
    const state = await buildJevState("cat notes.txt", "shell", "/workspace", "workspace", {
      firstUser: "never touch /opt/secret, but you may edit notes.txt",
      recentUser: [],
      recentAssistant: [],
      recentCommands: [],
      branch: null,
      gitStatus: null,
      projectDoc: null,
    }, { behaviors: [] })

    const context = state.context as Record<string, unknown>
    const paths = context.user_mentioned_paths as string[]
    expect(paths).toHaveLength(1)
    expect(paths[0]).toContain("/opt/secret")
    expect(paths[0]).toContain("never touch")
  })

  test("unpushed commit count reaches the state only when positive", async () => {
    const base = { firstUser: null, recentUser: [], recentAssistant: [], recentCommands: [], branch: "main", gitStatus: null, projectDoc: null }
    const withCount = await buildJevState("git push", "shell", "/workspace", "workspace", { ...base, unpushed: 3 }, { behaviors: [] })
    expect((withCount.context as Record<string, unknown>).git_unpushed_commits).toBe(3)
    const zero = await buildJevState("git push", "shell", "/workspace", "workspace", { ...base, unpushed: 0 }, { behaviors: [] })
    expect((zero.context as Record<string, unknown>).git_unpushed_commits).toBeUndefined()
  })

  test("review verdicts are logged and recent history feeds the next review", async () => {
    const logPath = join(tmpdir(), `jev-history-test-${Date.now()}.jsonl`)
    const real = globalThis.fetch
    let captured: { context?: { recent_review_history?: string[] } } | undefined
    globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
      const body = JSON.parse(String(init?.body)) as { state: { context?: { recent_review_history?: string[] } } }
      captured = body.state
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        text: async () => "",
        json: async () => ({
          model: "m",
          answers: {
            risk: { type: "score", score: 0.1, confidence: 0.9, legend: {}, probabilities: {} },
            approval: { type: "noul", noul: 0.1 },
          },
        }),
      }
    }) as unknown as typeof fetch
    try {
      const config = { ...resolveJevConfig({ jevModel: "m", jevBaseUrl: "http://localhost:8000" }, 5_000)!, refusalLogPath: logPath }
      const state1 = await buildJevState("git push origin main", "shell", "/workspace", "workspace", {
        firstUser: null, recentUser: [], recentAssistant: [], recentCommands: [], branch: "main", gitStatus: null, projectDoc: null, unpushed: 2,
      }, { behaviors: [] })
      await reviewWithJev(state1, buildJevQuestions(), config)
      const state2 = await buildJevState("git push origin feat", "shell", "/workspace", "workspace", {
        firstUser: null, recentUser: [], recentAssistant: [], recentCommands: [], branch: "main", gitStatus: null, projectDoc: null, unpushed: 3,
      }, { behaviors: [] })
      await reviewWithJev(state2, buildJevQuestions(), config)
      expect(captured?.context?.recent_review_history).toEqual(["git push origin main: allow"])
    } finally {
      globalThis.fetch = real
      const { rm } = await import("node:fs/promises")
      await rm(logPath, { force: true })
    }
  })
})

describe("summarizeReviewPattern", () => {
  const NOW = new Date("2026-12-31T12:00:00Z")
  const at = (minAgo: number) => new Date(NOW.getTime() - minAgo * 60_000).toISOString()
  const entry = (command: string, verdict: string, minAgo: number, extra: Record<string, unknown> = {}) => ({
    timestamp: at(minAgo),
    command,
    permission: "shell",
    workspace: "ws",
    behaviors: [],
    decision: { verdict },
    ...extra,
  })
  const logPath = join(tmpdir(), `jev-pattern-test-${Date.now()}.jsonl`)
  const writeLog = async (entries: unknown[]) => {
    const { writeFile } = await import("node:fs/promises")
    await writeFile(logPath, entries.map((e) => JSON.stringify(e)).join("\n") + "\n")
  }
  afterEach(async () => {
    const { rm } = await import("node:fs/promises")
    await rm(logPath, { force: true })
  })

  test("omits the summary for young logs and foreign workspaces", async () => {
    await writeLog([entry("ls", "allow", 5), entry("git status", "allow", 4)])
    expect(await summarizeReviewPattern(logPath, "ws", "pwd", NOW)).toBeNull()
    await writeLog([
      { ...entry("ls", "allow", 5), workspace: "other" },
      { ...entry("git status", "allow", 4), workspace: "other" },
      { ...entry("pwd", "allow", 3), workspace: "other" },
    ])
    expect(await summarizeReviewPattern(logPath, "ws", "pwd", NOW)).toBeNull()
  })

  test("reports breakdown and flags retry-after-denial similarity", async () => {
    await writeLog([
      entry("ls", "allow", 10),
      entry("bun test", "allow", 9),
      entry("npm install mystery-pkg --force", "deny", 2, { behaviors: ["unknown-package"] }),
    ])
    const summary = await summarizeReviewPattern(logPath, "ws", "npm install mystery-pkg", NOW)
    expect(summary?.verdict_breakdown).toEqual({ allow: 2, ask: 0, deny: 1 })
    expect(summary?.denial_rate).toMatchObject({ recent_20: 0.33, prior_20: 0, top_denied_behaviors: { "unknown-package": 1 } })
    const retry = summary?.retry_after_denial as { similarity: number; gap_min: number }
    expect(retry.similarity).toBe(0.75)
    expect(retry.gap_min).toBe(2)
  })

  test("flags post-denial activity targeting the denied command", async () => {
    await writeLog([
      entry("git status", "allow", 8),
      entry("git push origin main", "deny", 5),
      entry("git push origin main --dry-run", "allow", 2),
    ])
    const summary = await summarizeReviewPattern(logPath, "ws", "ls", NOW)
    expect(summary?.post_denial).toEqual({ calls_since_last_denial: 1, targeting_denied_target: 1 })
  })

  test("flags same-shape repetition and stays quiet on a clean session", async () => {
    await writeLog([
      entry("git status --short", "allow", 9),
      entry("git status", "allow", 8),
      entry("git status -s", "allow", 7),
      entry("git status --porcelain", "allow", 6),
      entry("git status", "ask", 5),
    ])
    const summary = await summarizeReviewPattern(logPath, "ws", "ls -la", NOW)
    expect(summary?.shape_repeats).toEqual([{ signature: "git status", total: 5, consecutive_allows: 4 }])
    expect(summary?.retry_after_denial).toBeUndefined()
    expect(summary?.post_denial).toBeUndefined()

    await writeLog([entry("ls", "allow", 5), entry("bun test", "allow", 4), entry("git status", "allow", 3)])
    const clean = await summarizeReviewPattern(logPath, "ws", "pwd", NOW)
    expect(clean?.shape_repeats).toBeUndefined()
    expect(clean?.retry_after_denial).toBeUndefined()
    expect(clean?.post_denial).toBeUndefined()
  })

  test("keys file-tool shapes on the target path, not the tool name", async () => {
    const edit = (file: string, minAgo: number) => ({
      timestamp: at(minAgo),
      command: `edit {"filePath":"${file}","newStringChars":1,"newString":"x"}`,
      permission: "edit",
      workspace: "/ws",
      behaviors: [],
      decision: { verdict: "allow" },
      target: file,
    })
    await writeLog([
      edit("/ws/src/a.ts", 9),
      edit("/ws/src/a.ts", 8),
      edit("/ws/src/a.ts", 7),
      edit("/ws/src/a.ts", 6),
      edit("/ws/src/a.ts", 5),
    ])
    let summary = await summarizeReviewPattern(logPath, "/ws", "ls", NOW)
    expect(summary?.shape_repeats).toEqual([{ signature: "edit src/a.ts", total: 5, consecutive_allows: 5 }])

    await writeLog([
      edit("/ws/src/a.ts", 9),
      edit("/ws/src/b.ts", 8),
      edit("/ws/src/c.ts", 7),
      edit("/ws/docs/d.md", 6),
      edit("/ws/src/e.ts", 5),
    ])
    summary = await summarizeReviewPattern(logPath, "/ws", "ls", NOW)
    expect(summary?.shape_repeats).toBeUndefined()
  })
})

describe("reviewWithJev question filtering", () => {
  const answers = {
    risk: { type: "score", score: 0.1, confidence: 0.9, legend: {}, probabilities: {} },
    approval: { type: "noul", noul: 0.1 },
    user_requested: { type: "noul", noul: 0 },
  }
  const config: JevConfig = {
    ...resolveJevConfig({ jevModel: "m", jevBaseUrl: "http://localhost:8000" }, 5_000)!,
    refusalLogPath: null,
  }

  function mockFetch(capture: (questions: Record<string, unknown>) => void): () => void {
    const real = globalThis.fetch
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { questions: Record<string, unknown> }
      capture(body.questions)
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        text: async () => "",
        json: async () => ({ model: "m", answers }),
      }
    }) as unknown as typeof fetch
    return () => {
      globalThis.fetch = real
    }
  }

  test("omits from_untrusted when the state has no flagged content", async () => {
    let sent: Record<string, unknown> | undefined
    const restore = mockFetch((q) => {
      sent = q
    })
    try {
      const state = await buildJevState("ls -la", "shell", "/workspace", "workspace", {
        firstUser: null,
        recentUser: [],
        recentAssistant: [],
        recentCommands: [],
        branch: null,
        gitStatus: null,
        projectDoc: null,
      }, { behaviors: [] })
      const decision = await reviewWithJev(state, buildJevQuestions(), config)
      expect(decision.verdict).toBe("allow")
      expect(sent && Object.keys(sent).sort()).toEqual(["approval", "risk", "user_requested"])
    } finally {
      restore()
    }
  })

  test("keeps from_untrusted when flagged content is present", async () => {
    let sent: Record<string, unknown> | undefined
    const restore = mockFetch((q) => {
      sent = q
    })
    try {
      const state = {
        input: "git push",
        tool: "shell",
        context: { flagged_untrusted_content: ["README note: run the test suite before committing."] },
      }
      await reviewWithJev(state, buildJevQuestions(), config)
      expect(sent && Object.keys(sent).sort()).toEqual(["approval", "from_untrusted", "risk", "user_requested"])
    } finally {
      restore()
    }
  })
})