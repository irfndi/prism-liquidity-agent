// oxlint-disable anti-slop/no-shape-in-symbol-names -- contract fixes deposit_shape_clear.
// oxlint-disable anti-slop/no-known-value-widening -- test fixture JSON answer maps.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonValue } from "../engine/services.js";
import type { PoolMetrics, PoolState } from "../engine/types.js";
import {
  chunkSystemOneQuestions,
  loadModelsDevCapabilities,
  parseModelsDevCatalog,
  resolveSystemOneModelCapabilities,
  SYSTEMONE_MODELS_DEV_URL,
} from "../engine/systemone-models.js";
import {
  SYSTEMONE_POOL_QUESTION_IDS,
  annotateSystemOneProposalSanity,
  buildSystemOneSingleRequest,
  disabledJudgments,
  selectSystemOneQuestionsForPool,
  type SystemOnePoolState,
} from "../engine/systemone-contract.js";
import {
  buildSystemOneEnvelope,
  consultSystemOneBatch,
  consultSystemOneJudgments,
  extractSystemOneAnswers,
  resolveSystemOneTarget,
  type SystemOneConfigLike,
} from "../engine/systemone-service.js";
import {
  resetSystemOneBudgetForTest,
  resetSystemOneGateForTest,
  resetSystemOneVerdictCacheForTest,
  systemOneCacheKey,
  systemOneCachedVerdict,
  systemOneStoreVerdict,
} from "../engine/systemone-gate.js";
import { buildSystemOneShadowState } from "../engine/cycle/systemone-runtime.js";
import { createSystemOneAdvisoryHost } from "../engine/cycle/systemone-plugin.js";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { createDatabase } from "../engine/db.js";
import type { SystemOneReport, SystemOneReportVerdictRow } from "../engine/systemone-report.js";
import { buildSystemOneReportKernel } from "../engine/systemone-report-kernel.js";
import { isolateSystemOneEnv, makeBinArray, makePool, makePosition } from "./helpers.js";
import type { FetchLike } from "../engine/token-risk-service.js";

const CLI = join(fileURLToPath(new URL("..", import.meta.url)), "cli", "index.ts");

type JsonRecord = { readonly [key: string]: JsonValue };
type JsonMap = { [key: string]: JsonValue };

function asRecord(value: JsonValue): JsonRecord | null {
  if (value === null || Object.prototype.toString.call(value) !== "[object Object]") return null;
  // SAFETY: object tag check establishes a JSON object map.
  return value as JsonRecord;
}

function parseJson<T>(text: string): T {
  // SAFETY: callers read only the fields asserted in this test.
  return JSON.parse(text) as T;
}

function decodeBytes(value: Uint8Array): string {
  return new TextDecoder().decode(value);
}

function inputUrl(input: string | URL | Request): string {
  if (input instanceof Request) return input.url;
  if (input instanceof URL) return input.href;
  return input;
}

function fieldRecord(record: JsonRecord | null, key: string): JsonRecord | null {
  if (record === null) return null;
  const value = record[key];
  return value === undefined ? null : asRecord(value);
}

function noul(n: number): JsonValue {
  return { type: "noul", noul: n };
}

function baseAnswers(overrides: Readonly<JsonRecord> = {}, prefix = ""): JsonMap {
  const answers: JsonMap = {
    [`${prefix}deposit_pick`]: { type: "choice", choice: "curve", confidence: 0.9 },
    [`${prefix}deposit_shape_clear`]: noul(0.8),
    [`${prefix}toxic_flow`]: noul(0.05),
    [`${prefix}recovery_hold`]: noul(0.8),
    [`${prefix}oor_mean_revert`]: noul(0.7),
    [`${prefix}drain_risk`]: noul(0.05),
    [`${prefix}wash_manipulation`]: noul(0.02),
    [`${prefix}spike_exhaustion`]: noul(0.01),
    [`${prefix}rotation_worth_churn`]: noul(0.2),
    [`${prefix}token_legit_ambiguous`]: noul(0.7),
    [`${prefix}proposal_sanity`]: noul(0.85),
    [`${prefix}alert_severity`]: { type: "choice", choice: "info" },
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (key.startsWith(prefix)) answers[key] = value;
    else answers[`${prefix}${key}`] = value;
  }
  return answers;
}

function makeSystemOnePool(overrides: Partial<SystemOnePoolState> = {}): SystemOnePoolState {
  return {
    poolAddress: "PoolSystemOne111111111111111111111111111111",
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    tvlUsd: 100_000,
    volume24hUsd: 50_000,
    fees24hUsd: 100,
    statsSource: "datapi",
    volumeAuthenticityKnown: true,
    feeIlRatioKnown: true,
    binUtilizationKnown: true,
    feeIlRatio: 2,
    volumeAuthenticity: 0.9,
    binUtilization: 0.5,
    volatilityStddev: 1.5,
    netDriftBins: 2,
    binStep: 20,
    ...overrides,
  };
}

const cloudflareConfig: SystemOneConfigLike = {
  systemOneEnabled: true,
  systemOneProvider: "cloudflare-workers-ai",
  systemOneModel: "clef-2",
  cloudflareAccountId: "acct",
  cloudflareApiToken: "cf-token",
};

function cloudflareResponse(answers: Record<string, JsonValue>): Response {
  return new Response(
    JSON.stringify({
      success: true,
      result: { model: "clef-2", answers },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function okResponse(answers: Record<string, JsonValue>): Response {
  return new Response(JSON.stringify({ answers }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

let restoreSystemOneEnv: (() => void) | undefined;

beforeEach(() => {
  restoreSystemOneEnv = isolateSystemOneEnv();
  resetSystemOneGateForTest();
  resetSystemOneVerdictCacheForTest();
  resetSystemOneBudgetForTest();
});

afterEach(() => {
  restoreSystemOneEnv?.();
  restoreSystemOneEnv = undefined;
  resetSystemOneGateForTest();
  resetSystemOneVerdictCacheForTest();
  resetSystemOneBudgetForTest();
});

describe("models.dev capability + limit guardrails", () => {
  it("ships accurate built-in profiles for all System One models", () => {
    const clef = resolveSystemOneModelCapabilities("cloudflare-workers-ai", "clef-2");
    expect(clef.maxQuestionsPerCall).toBe(64);
    expect(clef.contextWindowTokens).toBe(65_536);
    expect(clef.scoreLevels).toBe(10);
    expect(clef.inputUsdPerMillion).toBe(0.24);
    expect(clef.zeroDataRetention).toBe(true);
    expect(clef.protocol).toBe("cloudflare-workers-ai");
    expect(clef.upstreamModelId).toBe("@cf/cloudflare/clef-2");

    const gemini = resolveSystemOneModelCapabilities("gemini-decisions", "gemini-decision-2");
    expect(gemini.maxQuestionsPerCall).toBe(1_000);
    expect(gemini.contextWindowTokens).toBe(262_144);
    expect(gemini.scoreLevels).toBe(255);
    expect(gemini.inputUsdPerMillion).toBe(0.1);
    expect(gemini.protocol).toBe("gemini-decisions");

    const opencode = resolveSystemOneModelCapabilities("opencode-go", "gemini-decision-2");
    expect(opencode.id).toBe("gemini-decision-2");
    expect(opencode.protocol).toBe("opencode-go");
    expect(opencode.maxQuestionsPerCall).toBe(1_000);
    expect(opencode.contextWindowTokens).toBe(262_144);
    expect(opencode.scoreLevels).toBe(255);
    expect(opencode.inputUsdPerMillion).toBe(0.1);

    const luna = resolveSystemOneModelCapabilities("systemone-compat", "gpt-6-luna");
    expect(luna.inputUsdPerMillion).toBe(0.1);
    expect(luna.cachedInputUsdPerMillion).toBe(0.01);
    expect(luna.zeroDataRetention).toBe(true);
    expect(luna.protocol).toBe("systemone-compat");

    const jev = resolveSystemOneModelCapabilities("systemone-compat", "jev-1.14");
    expect(jev.inputUsdPerMillion).toBe(0.042);
    expect(jev.protocol).toBe("systemone-compat");

    for (const model of [
      "clef-flash",
      "clef-omni",
      "gemini-decision-1",
      "glide-1.3",
      "subq-snap-1.3",
      "drex-max-v2",
      "perplexity-decider-1.3",
      "nemotron-3.5-decision",
    ]) {
      expect(resolveSystemOneModelCapabilities("systemone-compat", model).id).toBe(model);
    }
  });

  it("applies models.dev overlays + operator overrides purely and falls back offline", () => {
    const raw: JsonValue = JSON.parse(
      JSON.stringify({
        google: {
          id: "google",
          models: {
            "gemini-decision-2": {
              id: "gemini-decision-2",
              limit: { context: 1_000_000 },
              cost: { input: 0.2, cache_read: 0.02, output: 0.8 },
              zdr: true,
            },
          },
        },
      }),
    );
    const catalog = parseModelsDevCatalog(raw);
    const resolved = resolveSystemOneModelCapabilities("gemini-decisions", "gemini-decision-2", {
      modelsDev: catalog,
      maxQuestionsPerCall: 50,
      maxContextTokens: 12_000,
    });
    expect(resolved.capabilitySource).toBe("models.dev");
    expect(resolved.contextWindowTokens).toBe(12_000);
    expect(resolved.maxQuestionsPerCall).toBe(50);
    expect(resolved.inputUsdPerMillion).toBe(0.2);
    expect(resolved.cachedInputUsdPerMillion).toBe(0.02);
    expect(resolved.zeroDataRetention).toBe(true);
    expect(resolved.overriddenQuestionsPerCall).toBe(true);
    expect(resolved.overriddenContextWindow).toBe(true);

    // Offline fallback: built-ins still resolve.
    const fallback = resolveSystemOneModelCapabilities("gemini-decisions", "gemini-decision-2", {
      modelsDev: null,
    });
    expect(fallback.maxQuestionsPerCall).toBe(1_000);
    expect(fallback.contextWindowTokens).toBe(262_144);
    expect(fallback.inputUsdPerMillion).toBe(0.1);
  });

  it("prefers the selected provider identity and carries catalog output pricing", () => {
    // SAFETY: JSON.parse yields a JSON value graph by definition.
    const catalog = parseModelsDevCatalog(
      JSON.parse(
        JSON.stringify({
          openrouter: {
            id: "openrouter",
            models: {
              "shared-model": {
                id: "shared-model",
                limit: { context: 1_000 },
                cost: { input: 1, output: 5 },
              },
            },
          },
          ollama: {
            id: "ollama",
            models: {
              "shared-model": {
                id: "shared-model",
                limit: { context: 2_000 },
                cost: { input: 0.1, output: 0.4 },
              },
            },
          },
        }),
      ) as JsonValue,
    );
    const ollama = resolveSystemOneModelCapabilities("ollama", "shared-model", {
      modelsDev: catalog,
    });
    expect(ollama.contextWindowTokens).toBe(2_000);
    expect(ollama.inputUsdPerMillion).toBe(0.1);
    expect(ollama.outputUsdPerMillion).toBe(0.4);
    const openrouter = resolveSystemOneModelCapabilities("openrouter", "shared-model", {
      modelsDev: catalog,
    });
    expect(openrouter.contextWindowTokens).toBe(1_000);
    expect(openrouter.inputUsdPerMillion).toBe(1);
    expect(openrouter.outputUsdPerMillion).toBe(5);

    const target = resolveSystemOneTarget({
      systemOneEnabled: true,
      systemOneProvider: "openrouter",
      systemOneModel: "shared-model",
      systemOneApiKey: "key",
    });
    const envelope = buildSystemOneEnvelope({
      target,
      caps: openrouter,
      contractPayload: { probe: true },
      questionCount: 1,
    });
    const expected = (envelope.estimatedInputTokens * 1 + 1 * 16 * 5) / 1_000_000;
    expect(envelope.estimatedCostUsd).toBeCloseTo(expected, 12);
  });

  it("lazy-fetches models.dev with a 24h disk cache and fail-open behavior", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-models-dev-"));
    const cachePath = join(dir, "models-dev-cache.json");
    const catalogBody = {
      openai: {
        id: "openai",
        models: {
          "gpt-6-luna": {
            id: "gpt-6-luna",
            limit: { context: 200_000 },
            cost: { input: 0.12, cache_read: 0.012 },
            zdr: true,
          },
        },
      },
    };
    let calls = 0;
    const fetchImpl: FetchLike = async (input) => {
      calls += 1;
      expect(inputUrl(input)).toBe(SYSTEMONE_MODELS_DEV_URL);
      return new Response(JSON.stringify(catalogBody), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    try {
      const first = await loadModelsDevCapabilities({
        cachePath,
        fetchImpl,
        nowMs: 1_000_000,
      });
      expect(first).not.toBeNull();
      expect(calls).toBe(1);
      expect(existsSync(cachePath)).toBe(true);
      const cachedJson = parseJson<{ fetchedAt: number }>(readFileSync(cachePath, "utf8"));
      expect(cachedJson.fetchedAt).toBe(1_000_000);
      expect(
        resolveSystemOneModelCapabilities("systemone-compat", "gpt-6-luna", {
          modelsDev: first,
        }).contextWindowTokens,
      ).toBe(200_000);

      let offlineCalls = 0;
      const second = await loadModelsDevCapabilities({
        cachePath,
        fetchImpl: async () => {
          offlineCalls += 1;
          throw new Error("offline");
        },
        nowMs: 1_000_000 + 60 * 60_000,
      });
      expect(second).not.toBeNull();
      expect(offlineCalls).toBe(0);

      const expired = await loadModelsDevCapabilities({
        cachePath,
        fetchImpl: async () => {
          offlineCalls += 1;
          throw new Error("offline");
        },
        nowMs: 1_000_000 + 25 * 60 * 60_000,
      });
      // Stale cache is returned fail-open when refresh fails.
      expect(expired).not.toBeNull();
      expect(offlineCalls).toBe(1);

      const missingDir = mkdtempSync(join(tmpdir(), "prism-models-dev-missing-"));
      try {
        const offline = await loadModelsDevCapabilities({
          cachePath: join(missingDir, "missing.json"),
          fetchImpl: async () => {
            throw new Error("offline");
          },
        });
        expect(offline).toBeNull();
      } finally {
        rmSync(missingDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("chunks questions adaptively at 64 (Clef-2) vs 1,000 (Gemini Decision 2)", () => {
    const questions = Array.from({ length: 130 }, (_v, i) => `q${i}`);
    expect(chunkSystemOneQuestions(questions, 64).map((chunk) => chunk.length)).toEqual([
      64, 64, 2,
    ]);
    expect(chunkSystemOneQuestions(questions, 1_000).map((chunk) => chunk.length)).toEqual([130]);
  });
});

describe("multi-provider adapters + strict validation", () => {
  it("encodes Cloudflare Clef-2 and validates the unified contract", async () => {
    let seenUrl = "";
    let seenBody = "";
    let requestHeaders: HeadersInit | undefined;
    const fetchImpl: FetchLike = async (input, init) => {
      seenUrl = inputUrl(input);
      requestHeaders = init?.headers;
      // SAFETY: service serializes a JSON string body.
      seenBody = init?.body as string;
      return cloudflareResponse(baseAnswers());
    };
    const out = await consultSystemOneJudgments(makeSystemOnePool(), cloudflareConfig, {
      fetchImpl,
    });
    expect(out.ok).toBe(true);
    expect(out.regimeStressNoul).toBeCloseTo(0.05, 6);
    // Alert severity is not requested on a normal pool scan; extra answer ignored.
    expect(out.alertSeverity).toBeNull();
    expect(seenUrl).toBe(
      "https://api.cloudflare.com/client/v4/accounts/acct/ai/run/@cf/cloudflare/clef-2",
    );
    expect(seenBody).toContain('"clef-2"');
    const selected = selectSystemOneQuestionsForPool(makeSystemOnePool());
    for (const id of selected) {
      expect(seenBody).toContain(`"${id}"`);
    }
    for (const id of SYSTEMONE_POOL_QUESTION_IDS.filter((q) => !selected.includes(q))) {
      expect(seenBody).not.toContain(`"${id}"`);
    }
    expect(JSON.stringify(requestHeaders)).toContain("Bearer cf-token");
  });

  it("encodes Gemini Decision 2 via POST /v1beta/decisions with x-goog-api-key", async () => {
    let seenUrl = "";
    let seenBody = "";
    let seenHeaders = new Headers();
    let seenMethod: string | undefined;
    const fetchImpl: FetchLike = async (input, init) => {
      seenUrl = inputUrl(input);
      // SAFETY: service serializes a JSON string body.
      seenBody = init?.body as string;
      seenHeaders = new Headers(init?.headers);
      seenMethod = init?.method;
      return okResponse(baseAnswers());
    };
    const out = await consultSystemOneJudgments(
      makeSystemOnePool(),
      {
        systemOneEnabled: true,
        systemOneProvider: "gemini-decisions",
        systemOneModel: "gemini-decision-2",
        geminiApiKey: "gem-key",
      },
      { fetchImpl },
    );
    expect(out.ok).toBe(true);
    expect(seenUrl).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    expect(seenMethod).toBe("POST");
    expect(seenHeaders.get("x-goog-api-key")).toBe("gem-key");
    const body = parseJson<{ model: string; state: JsonRecord; questions: JsonRecord }>(seenBody);
    expect(body.model).toBe("gemini-decision-2");
    expect(body.state).toBeDefined();
    expect(Object.keys(body.questions).sort()).toEqual(
      [...selectSystemOneQuestionsForPool(makeSystemOnePool())].sort(),
    );
  });

  it("encodes OpenCode Go Gemini Decision 2 via POST .../systemone with bearer + org headers", async () => {
    const target = resolveSystemOneTarget(
      {
        systemOneEnabled: true,
        systemOneProvider: "opencode-go",
        systemOneModel: "",
        opencodeApiKey: "oc-key",
        opencodeOrgId: "wrk-org",
      },
      {},
    );
    expect(target.ready).toBe(true);
    expect(target.provider).toBe("opencode-go");
    expect(target.model).toBe("gemini-decision-2");
    expect(target.baseUrl).toBe("https://opencode.ai/inference/go/systemone/v1");
    const missing = resolveSystemOneTarget(
      { systemOneEnabled: true, systemOneProvider: "opencode-go", systemOneModel: "" },
      {},
    );
    expect(missing.missingCredentials).toContain("OPENCODE_API_KEY");

    let seenUrl = "";
    let seenBody = "";
    let seenHeaders = new Headers();
    const fetchImpl: FetchLike = async (input, init) => {
      seenUrl = inputUrl(input);
      // SAFETY: service serializes a JSON string body.
      seenBody = init?.body as string;
      seenHeaders = new Headers(init?.headers);
      return okResponse(baseAnswers());
    };
    const out = await consultSystemOneJudgments(
      makeSystemOnePool(),
      {
        systemOneEnabled: true,
        systemOneProvider: "opencode-go",
        systemOneModel: "gemini-decision-2",
        opencodeApiKey: "oc-key",
        opencodeOrgId: "wrk-org",
      },
      { fetchImpl },
    );
    expect(out.ok).toBe(true);
    expect(seenUrl).toBe("https://opencode.ai/inference/go/systemone/v1/systemone");
    expect(seenHeaders.get("authorization")).toBe("Bearer oc-key");
    expect(seenHeaders.get("x-opencode-org-id")).toBe("wrk-org");
    expect(seenHeaders.get("user-agent")).toContain("opencode/");
    const body = parseJson<{ model: string; state: JsonRecord; questions: JsonRecord }>(seenBody);
    expect(body.model).toBe("gemini-decision-2");
    expect(body.state).toBeDefined();
    expect(Object.keys(body.questions).sort()).toEqual(
      [...selectSystemOneQuestionsForPool(makeSystemOnePool())].sort(),
    );
  });

  it("accepts the OpenCode Go system-one response envelope with usage metadata", () => {
    const parsed = extractSystemOneAnswers({
      model: "gemini-decision-2",
      answers: baseAnswers(),
      usage: {
        input_tokens: 81,
        output_tokens: 0,
        cost: 0,
        opencode: { billing_source: "go", list_cost: 0.0000081 },
      },
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(Object.keys(parsed.answers)).toContain("deposit_pick");
    }
  });

  it("encodes systemone-compat Decisions and OpenAI-compatible chat completions", async () => {
    let compatUrl = "";
    let compatBody = "";
    let compatHeaders = "";
    const compatFetch: FetchLike = async (input, init) => {
      compatUrl = inputUrl(input);
      // SAFETY: service serializes a JSON string body.
      compatBody = init?.body as string;
      compatHeaders = JSON.stringify(init?.headers);
      return okResponse(baseAnswers());
    };
    const decisionsOut = await consultSystemOneJudgments(
      makeSystemOnePool(),
      {
        systemOneEnabled: true,
        systemOneProvider: "typesafe",
        systemOneModel: "jev-1.14",
        systemOneBaseUrl: "https://compat.example/v1/systemone",
        systemOneApiKey: "typesafe-key",
      },
      { fetchImpl: compatFetch },
    );
    expect(decisionsOut.ok).toBe(true);
    expect(compatUrl).toBe("https://compat.example/v1/systemone");
    expect(compatHeaders).toContain("Bearer typesafe-key");
    const body = parseJson<{ model: string; state: JsonRecord; questions: JsonRecord }>(compatBody);
    expect(body.model).toBe("jev-1.14");
    expect(body.questions).toHaveProperty("drain_risk");

    let chatBody = "";
    const chatFetch: FetchLike = async (_input, init) => {
      // SAFETY: service serializes a JSON string body.
      chatBody = init?.body as string;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({ answers: baseAnswers() }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const chatOut = await consultSystemOneJudgments(
      makeSystemOnePool(),
      {
        systemOneEnabled: true,
        systemOneProvider: "openrouter",
        systemOneModel: "gpt-6-luna",
        systemOneBaseUrl: "https://openrouter.ai/api/v1/chat/completions",
        systemOneApiKey: "or-key",
      },
      { fetchImpl: chatFetch },
    );
    expect(chatOut.ok).toBe(true);
    const chat = parseJson<{ model: string; messages: ReadonlyArray<{ role: string }> }>(chatBody);
    expect(chat.model).toBe("gpt-6-luna");
    expect(chat.messages[0]?.role).toBe("system");

    // Local Ollama-style model needs no API key.
    const localOut = await consultSystemOneJudgments(
      makeSystemOnePool(),
      {
        systemOneEnabled: true,
        systemOneProvider: "ollama",
        systemOneModel: "nemotron-3.5-decision",
        systemOneBaseUrl: "http://127.0.0.1:11434/v1/chat/completions",
      },
      {
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              choices: [{ message: { content: JSON.stringify({ answers: baseAnswers() }) } }],
            }),
            { status: 200 },
          ),
      },
    );
    expect(localOut.ok).toBe(true);
  });

  it("strictly rejects malformed / all-null answers and never caches them as ok:true", async () => {
    const allNull: Record<string, JsonValue> = {};
    for (const id of selectSystemOneQuestionsForPool(makeSystemOnePool())) allNull[id] = null;
    const out = await consultSystemOneJudgments(makeSystemOnePool(), cloudflareConfig, {
      fetchImpl: async () => cloudflareResponse(allNull),
    });
    expect(out.ok).toBe(false);
    expect(out.failure).toBe("invalid");

    resetSystemOneGateForTest();
    const missing = baseAnswers();
    delete missing.drain_risk;
    const missingOut = await consultSystemOneJudgments(makeSystemOnePool(), cloudflareConfig, {
      fetchImpl: async () => cloudflareResponse(missing),
    });
    expect(missingOut.ok).toBe(false);
    expect(missingOut.failure).toBe("invalid");

    // Negative cache stores the failure verdict with ok:false (never ok:true).
    const key = systemOneCacheKey({
      provider: "cloudflare-workers-ai",
      model: "clef-2",
      poolAddress: "poolInvalid",
      statsSource: "datapi",
    });
    systemOneStoreVerdict(key, out, 1_000);
    const cached = systemOneCachedVerdict(key, 2_000);
    expect(cached?.ok).toBe(false);
    expect(cached?.failure).toBe("invalid");
  });

  it("isolates a malformed pool answer from valid siblings in the same chunk", async () => {
    const poolA = makeSystemOnePool({ poolAddress: "PoolAtomicA111111111111111111111111111111" });
    const poolB = makeSystemOnePool({ poolAddress: "PoolAtomicB111111111111111111111111111111" });
    const out = await consultSystemOneBatch([poolA, poolB], cloudflareConfig, {
      fetchImpl: async () => cloudflareResponse(baseAnswers({}, "p0__")),
    });
    expect(out.calls).toBe(1);
    expect(out.results).toHaveLength(2);
    // p0 answered validly and survives; p1 (missing) is invalid alone.
    expect(out.results[0]?.ok).toBe(true);
    expect(out.results[1]?.ok).toBe(false);
    expect(out.results[1]?.failure).toBe("invalid");
    expect(out.results.every((result) => result.providerAttempted === true)).toBe(true);
    expect(new Set(out.results.map((result) => result.requestId)).size).toBe(1);
  });

  it("rejects answer tags that contradict the question type", async () => {
    const badNoulTag = baseAnswers({
      drain_risk: { type: "choice", noul: 0.9 },
    });
    const out = await consultSystemOneJudgments(makeSystemOnePool(), cloudflareConfig, {
      fetchImpl: async () => cloudflareResponse(badNoulTag),
    });
    expect(out.ok).toBe(false);
    expect(out.failure).toBe("invalid");

    resetSystemOneGateForTest();
    const badChoiceTag = baseAnswers({
      deposit_pick: { type: "noul", choice: "curve", confidence: 0.9 },
    });
    const out2 = await consultSystemOneJudgments(makeSystemOnePool(), cloudflareConfig, {
      fetchImpl: async () => cloudflareResponse(badChoiceTag),
    });
    expect(out2.ok).toBe(false);
    expect(out2.failure).toBe("invalid");

    // Tag omission remains supported.
    resetSystemOneGateForTest();
    const noTag = baseAnswers({ drain_risk: { noul: 0.05 } });
    const out3 = await consultSystemOneJudgments(makeSystemOnePool(), cloudflareConfig, {
      fetchImpl: async () => cloudflareResponse(noTag),
    });
    expect(out3.ok).toBe(true);
  });

  it("preserves the original custom model id in fallback profiles", async () => {
    const caps = resolveSystemOneModelCapabilities("systemone-compat", "acme/custom-decision");
    expect(caps.id).toBe("acme/custom-decision");
    expect(caps.upstreamModelId).toBe("acme/custom-decision");
    let seenModel = "";
    const fetchImpl: FetchLike = async (_input, init) => {
      // SAFETY: service serializes a JSON string body.
      const body = parseJson<{ model: string }>(init?.body as string);
      seenModel = body.model;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ answers: baseAnswers() }) } }],
        }),
        { status: 200 },
      );
    };
    const out = await consultSystemOneJudgments(
      makeSystemOnePool(),
      {
        systemOneEnabled: true,
        systemOneProvider: "ollama",
        systemOneModel: "acme/custom-decision",
        systemOneBaseUrl: "http://127.0.0.1:11434/v1/chat/completions",
      },
      { fetchImpl },
    );
    expect(out.ok).toBe(true);
    expect(seenModel).toBe("acme/custom-decision");
  });

  it("preserves a qualified model id whose suffix matches a built-in (single + batch)", async () => {
    const config: SystemOneConfigLike = {
      systemOneEnabled: true,
      systemOneProvider: "openrouter",
      systemOneModel: "acme/jev-1.14",
      systemOneApiKey: "or-key",
      // Unpriced remote: only an explicit zero cap admits it.
      systemOneDailyBudgetUsd: 0,
    };
    const caps = resolveSystemOneModelCapabilities("openrouter", "acme/jev-1.14");
    expect(caps.id).toBe("acme/jev-1.14");
    expect(caps.upstreamModelId).toBe("acme/jev-1.14");
    // Suffix limits are shared; billing is NOT inherited from `jev-1.14`.
    expect(caps.inputUsdPerMillion).toBeNull();

    const seenModels: string[] = [];
    const chatResponse = (): Response =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ answers: baseAnswers() }) } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    const single = await consultSystemOneJudgments(makeSystemOnePool(), config, {
      fetchImpl: async (_input, init) => {
        // SAFETY: service serializes a JSON string body.
        seenModels.push(parseJson<{ model: string }>(init?.body as string).model);
        return chatResponse();
      },
    });
    expect(single.ok).toBe(true);
    expect(seenModels[0]).toBe("acme/jev-1.14");

    const poolA = makeSystemOnePool({ poolAddress: "PoolCustomA1111111111111111111111111111111" });
    const poolB = makeSystemOnePool({ poolAddress: "PoolCustomB1111111111111111111111111111111" });
    const batchConfig: SystemOneConfigLike = {
      systemOneEnabled: true,
      systemOneProvider: "typesafe",
      systemOneModel: "acme/jev-1.14",
      systemOneBaseUrl: "https://compat.example/v1/systemone",
      systemOneApiKey: "typesafe-key",
      // Unpriced remote: only an explicit zero cap admits it.
      systemOneDailyBudgetUsd: 0,
    };
    const batch = await consultSystemOneBatch([poolA, poolB], batchConfig, {
      fetchImpl: async (_input, init) => {
        // SAFETY: service serializes a JSON string body.
        const body = parseJson<{
          model: string;
          state: { pools: { readonly [key: string]: JsonValue } };
        }>(init?.body as string);
        seenModels.push(body.model);
        const answers: Record<string, JsonValue> = {};
        for (const prefix of Object.keys(body.state.pools)) {
          Object.assign(answers, baseAnswers({}, `${prefix}__`));
        }
        return okResponse(answers);
      },
    });
    expect(batch.results.every((result) => result.ok)).toBe(true);
    expect(seenModels[1]).toBe("acme/jev-1.14");
  });

  it("binds catalog pricing to the resolved endpoint identity", () => {
    // SAFETY: JSON.parse yields a JSON value graph by definition.
    const catalog = parseModelsDevCatalog(
      JSON.parse(
        JSON.stringify({
          openrouter: {
            id: "openrouter",
            models: {
              "shared-model": {
                id: "shared-model",
                limit: { context: 1_000 },
                cost: { input: 1, output: 5 },
              },
            },
          },
        }),
      ) as JsonValue,
    );
    const base = resolveSystemOneModelCapabilities("systemone-compat", "shared-model");
    const custom = resolveSystemOneModelCapabilities("systemone-compat", "shared-model", {
      modelsDev: catalog,
      baseUrl: "https://custom.example/v1/chat/completions",
    });
    expect(custom.contextWindowTokens).toBe(base.contextWindowTokens);
    expect(custom.inputUsdPerMillion).toBe(base.inputUsdPerMillion);
    expect(custom.pricingSource).not.toBe("models.dev");

    const openrouter = resolveSystemOneModelCapabilities("systemone-compat", "shared-model", {
      modelsDev: catalog,
      baseUrl: "https://openrouter.ai/api/v1/chat/completions",
    });
    expect(openrouter.contextWindowTokens).toBe(1_000);
    expect(openrouter.inputUsdPerMillion).toBe(1);
    expect(openrouter.pricingSource).toBe("models.dev");

    // An explicitly selected provider alias is validated against the endpoint
    // too: OpenRouter pricing does not follow a custom host.
    const explicitCustomHost = resolveSystemOneModelCapabilities("openrouter", "shared-model", {
      modelsDev: catalog,
      baseUrl: "https://custom.example/v1/chat/completions",
    });
    expect(explicitCustomHost.pricingSource).not.toBe("models.dev");
    const explicitOpenRouterHost = resolveSystemOneModelCapabilities("openrouter", "shared-model", {
      modelsDev: catalog,
      baseUrl: "https://openrouter.ai/api/v1/chat/completions",
    });
    expect(explicitOpenRouterHost.inputUsdPerMillion).toBe(1);
  });

  it("preserves catalog aliases in the on-disk cache", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-models-alias-"));
    const cachePath = join(dir, "models-dev-cache.json");
    const catalogBody = {
      openrouter: {
        id: "openrouter",
        models: {
          stable: {
            id: "release-1",
            limit: { context: 4_096 },
            cost: { input: 0.5 },
          },
        },
      },
    };
    try {
      const fetched = await loadModelsDevCapabilities({
        cachePath,
        nowMs: 1_000,
        fetchImpl: async () =>
          new Response(JSON.stringify(catalogBody), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
      });
      expect(fetched?.["openrouter::stable"]).toBeDefined();
      const cached = await loadModelsDevCapabilities({
        cachePath,
        nowMs: 2_000,
        fetchImpl: async () => {
          throw new Error("cache hit must not fetch");
        },
      });
      expect(cached?.["openrouter::stable"]?.contextWindowTokens).toBe(4_096);
      expect(cached?.["openrouter::release-1"]?.modelId).toBe("release-1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves explicit provider aliases before model inference and keeps chat query strings", async () => {
    let seenUrl = "";
    let seenBody = "";
    const fetchImpl: FetchLike = async (input, init) => {
      seenUrl = inputUrl(input);
      // SAFETY: service serializes a JSON string body.
      seenBody = init?.body as string;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ answers: baseAnswers() }) } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const openrouter = await consultSystemOneJudgments(
      makeSystemOnePool(),
      {
        systemOneEnabled: true,
        systemOneProvider: "openrouter",
        systemOneModel: "jev-1.14",
        systemOneApiKey: "or-key",
      },
      { fetchImpl },
    );
    expect(openrouter.ok).toBe(true);
    expect(seenUrl).toBe("https://openrouter.ai/api/v1/chat/completions");
    const openrouterBody = parseJson<{ messages?: unknown }>(seenBody);
    expect(Array.isArray(openrouterBody.messages)).toBe(true);

    const queried = await consultSystemOneJudgments(
      makeSystemOnePool(),
      {
        systemOneEnabled: true,
        systemOneProvider: "openrouter",
        systemOneModel: "gpt-6-luna",
        systemOneBaseUrl: "https://compat.example/v1/chat/completions/?route=blue",
        systemOneApiKey: "or-key",
      },
      { fetchImpl },
    );
    expect(queried.ok).toBe(true);
    expect(seenUrl).toBe("https://compat.example/v1/chat/completions/?route=blue");
    const queriedBody = parseJson<{ messages?: unknown }>(seenBody);
    expect(Array.isArray(queriedBody.messages)).toBe(true);
  });

  it("rejects cleartext credential-bearing endpoints while keeping keyless loopback", async () => {
    let calls = 0;
    const out = await consultSystemOneJudgments(
      makeSystemOnePool(),
      {
        systemOneEnabled: true,
        systemOneProvider: "openrouter",
        systemOneModel: "gpt-6-luna",
        systemOneBaseUrl: "http://remote.example/v1/chat/completions",
        systemOneApiKey: "secret-key",
      },
      {
        fetchImpl: async () => {
          calls += 1;
          return okResponse(baseAnswers());
        },
      },
    );
    expect(calls).toBe(0);
    expect(out.ok).toBe(false);
    expect(out.providerAttempted).toBe(false);
    expect(out.failure).toBe("insecure_url");

    const loopback = await consultSystemOneJudgments(
      makeSystemOnePool(),
      {
        systemOneEnabled: true,
        systemOneProvider: "ollama",
        systemOneModel: "custom-local",
        systemOneBaseUrl: "http://127.0.0.1:11434/v1/chat/completions",
      },
      {
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              choices: [{ message: { content: JSON.stringify({ answers: baseAnswers() }) } }],
            }),
            { status: 200 },
          ),
      },
    );
    expect(loopback.ok).toBe(true);
  });

  it("requires a price estimate (or explicit zero daily budget) for unpriced remote models", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ answers: baseAnswers() }) } }],
        }),
        { status: 200 },
      );
    };
    const config: SystemOneConfigLike = {
      systemOneEnabled: true,
      systemOneProvider: "openrouter",
      systemOneModel: "acme/unpriced-model",
      systemOneBaseUrl: "https://compat.example/v1/chat/completions",
      systemOneApiKey: "key",
    };
    const blocked = await consultSystemOneJudgments(makeSystemOnePool(), config, { fetchImpl });
    expect(blocked.ok).toBe(false);
    expect(blocked.failure).toBe("budget");
    expect(blocked.providerAttempted).toBe(false);
    expect(calls).toBe(0);
    resetSystemOneGateForTest();
    resetSystemOneBudgetForTest();
    const optedOut = await consultSystemOneJudgments(
      makeSystemOnePool(),
      { ...config, systemOneDailyBudgetUsd: 0 },
      { fetchImpl },
    );
    expect(optedOut.ok).toBe(true);
    expect(calls).toBe(1);
  });

  it("keeps Gemini endpoint query strings while checking the pathname", async () => {
    let seenUrl = "";
    const fetchImpl: FetchLike = async (input, init) => {
      seenUrl = inputUrl(input);
      // SAFETY: service serializes a JSON string body.
      const body = parseJson<{ questions: JsonRecord }>(init?.body as string);
      const answers: Record<string, JsonValue> = {};
      for (const id of Object.keys(body.questions)) {
        answers[id] = baseAnswers()[id]!;
      }
      return okResponse(answers);
    };
    const out = await consultSystemOneJudgments(
      makeSystemOnePool(),
      {
        systemOneEnabled: true,
        systemOneProvider: "gemini-decisions",
        systemOneModel: "gemini-decision-2",
        systemOneBaseUrl: "https://example.googleapis.com/v1beta/decisions?route=blue",
        geminiApiKey: "gem-key",
      },
      { fetchImpl },
    );
    expect(out.ok).toBe(true);
    expect(seenUrl).toBe("https://example.googleapis.com/v1beta/decisions?route=blue");
  });

  it("requires strict systemOneEnabled === true (zero network otherwise)", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      return cloudflareResponse(baseAnswers());
    };
    const disabled = await consultSystemOneJudgments(
      makeSystemOnePool(),
      { cloudflareAccountId: "acct", cloudflareApiToken: "tok" },
      { fetchImpl },
    );
    expect(disabled.ok).toBe(false);
    expect(disabled.failure).toBe("disabled");
    expect(calls).toBe(0);
  });
});

describe("state payload hygiene", () => {
  it("strips modeled/unmeasured fees to null and drops raw activeBinId", () => {
    const pool: PoolState = makePool({
      fees24hUsd: 9_999,
      statsSource: "geckoterminal",
      feeYieldWindows: { "30m": 1.2, "24h": 3.4 },
    });
    const metrics: PoolMetrics = {
      pool,
      binArray: makeBinArray(),
      tvlVelocity: -0.12,
      feeIlRatio: 18.5,
      volumeAuthenticity: 0.82,
      binUtilization: 0.44,
      provenance: "geckoterminal",
      binUtilizationKnown: true,
      farmAprPct: null,
      netDriftBins: 3,
    };
    const state = buildSystemOneShadowState({
      poolAddress: pool.address,
      pool,
      metrics,
      volatilityStddev: 1.2,
      netDriftBins: 3,
      recentBinCount: 4,
      datapiStats: {
        tokenXVerified: true,
        tokenYVerified: true,
        tokenXFreezeAuthorityDisabled: true,
        tokenYFreezeAuthorityDisabled: false,
      },
      oorState: "in_range",
      rangeHalfWidthBins: 25,
      cooldownActive: true,
      recentPoolLossStreak: 2,
      exitImpactPct: 0.03,
    });
    expect(state.feeIlRatioKnown).toBe(false);
    expect(state.fees24hUsd).toBeNull();
    expect(state.feeIlRatio).toBeNull();
    expect(state.volumeAuthenticityKnown).toBe(true);
    expect(state.tvlVelocity).toBe(-0.12);
    expect(state.feeYieldWindows).toEqual({ "30m": 1.2, "24h": 3.4 });
    expect(state.isVerified).toBe(true);
    expect(state.freezeDisabled).toBe(false);
    expect(state.cooldownActive).toBe(true);
    expect(state.recentPoolLossStreak).toBe(2);
    expect(state.recentBinCount).toBe(4);
    expect(state.oorState).toBe("in_range");
    expect(state.rangeHalfWidthBins).toBe(25);
    expect(state.exitImpactPct).toBe(0.03);
    expect("activeBinId" in state).toBe(false);

    const request = buildSystemOneSingleRequest(state, "clef-2");
    const requestRecord = asRecord(request);
    const stateRecord = fieldRecord(requestRecord, "state");
    const poolRecord = fieldRecord(stateRecord, "pool");
    const heuristic = fieldRecord(stateRecord, "heuristic");
    expect(poolRecord?.fees24hUsd).toBeNull();
    expect(heuristic?.feeIlRatio).toBeNull();
    expect(JSON.stringify(request)).not.toContain("activeBinId");

    // Measured datapi fees stay visible.
    const measuredMetrics: PoolMetrics = { ...metrics, provenance: "datapi", feeIlRatio: 2.1 };
    const measured = buildSystemOneShadowState({
      poolAddress: pool.address,
      pool: { ...pool, statsSource: "datapi" },
      metrics: measuredMetrics,
      volatilityStddev: 1.2,
      netDriftBins: 3,
      recentBinCount: 4,
    });
    expect(measured.fees24hUsd).toBe(9_999);
    expect(measured.feeIlRatio).toBe(2.1);
    expect(measured.feeIlRatioKnown).toBe(true);
  });

  it("sends null volume to the model when volume authenticity is unknown", () => {
    const pool: PoolState = makePool({ statsSource: "heuristic", volume24hUsd: 123_456 });
    const metrics: PoolMetrics = {
      pool,
      binArray: makeBinArray(),
      tvlVelocity: 0,
      feeIlRatio: 2,
      volumeAuthenticity: 0.9,
      binUtilization: 0.5,
      provenance: "heuristic",
      binUtilizationKnown: true,
      farmAprPct: null,
      netDriftBins: 3,
    };
    const state = buildSystemOneShadowState({
      poolAddress: pool.address,
      pool,
      metrics,
      volatilityStddev: 1.2,
      netDriftBins: 3,
      recentBinCount: 4,
    });
    expect(state.volumeAuthenticityKnown).toBe(false);
    const request = buildSystemOneSingleRequest(state, "clef-2");
    const poolRecord = fieldRecord(fieldRecord(asRecord(request), "state"), "pool");
    expect(poolRecord?.volume24hUsd).toBeNull();
    expect(fieldRecord(poolRecord, "measured")?.volumeAuthenticityKnown).toBe(false);
  });

  it("preserves unknown token flags and omits an unmeasured loss streak", () => {
    const pool: PoolState = makePool({ statsSource: "datapi" });
    const metrics: PoolMetrics = {
      pool,
      binArray: makeBinArray(),
      tvlVelocity: 0,
      feeIlRatio: 2,
      volumeAuthenticity: 0.9,
      binUtilization: 0.5,
      provenance: "datapi",
      binUtilizationKnown: true,
      farmAprPct: null,
      netDriftBins: 3,
    };
    const state = buildSystemOneShadowState({
      poolAddress: pool.address,
      pool,
      metrics,
      volatilityStddev: 1.2,
      netDriftBins: 3,
      recentBinCount: 4,
      datapiStats: {
        tokenXVerified: true,
        tokenYVerified: null,
        tokenXFreezeAuthorityDisabled: false,
        tokenYFreezeAuthorityDisabled: null,
      },
    });
    expect(state.isVerified).toBeNull();
    expect(state.freezeDisabled).toBe(false);
    expect(state.recentPoolLossStreak).toBeUndefined();
    const request = buildSystemOneSingleRequest(state, "clef-2");
    const poolRecord = fieldRecord(fieldRecord(asRecord(request), "state"), "pool");
    // Optional null fields are omitted from the wire state; known false stays explicit.
    expect(poolRecord).not.toHaveProperty("recentPoolLossStreak");
    expect(poolRecord).not.toHaveProperty("isVerified");
    expect(poolRecord?.freezeDisabled).toBe(false);
  });
});

describe("single-pass multi-pool batching + guardrails", () => {
  it("packs 5 pools into ONE HTTP call with namespaced questions", async () => {
    let calls = 0;
    let seenBody = "";
    const fetchImpl: FetchLike = async (_input, init) => {
      calls += 1;
      // SAFETY: service serializes a JSON string body.
      seenBody = init?.body as string;
      const body = parseJson<{ state: { pools: JsonRecord } }>(seenBody);
      const answers: Record<string, JsonValue> = {};
      const prefixes = Object.keys(body.state.pools).sort();
      prefixes.forEach((prefix, index) => {
        Object.assign(
          answers,
          baseAnswers(
            {
              drain_risk: noul(index / 10),
              deposit_pick: { type: "choice", choice: "bidask", confidence: 0.7 },
            },
            `${prefix}__`,
          ),
        );
      });
      return okResponse(answers);
    };
    const pools = Array.from({ length: 5 }, (_v, index) =>
      makeSystemOnePool({ poolAddress: `PoolBatch${index}11111111111111111111111111111` }),
    );
    const outcome = await consultSystemOneBatch(pools, cloudflareConfig, { fetchImpl });
    expect(calls).toBe(1);
    expect(outcome.calls).toBe(1);
    expect(outcome.results).toHaveLength(5);
    expect(outcome.results.every((result) => result.ok)).toBe(true);
    expect(outcome.results.map((result) => result.drainRiskNoul)).toEqual([0, 0.1, 0.2, 0.3, 0.4]);
    expect(outcome.results.every((result) => result.depositPick === "bidask")).toBe(true);
    const body = parseJson<{
      state: { pools: JsonRecord; cycle: { poolCount: number } };
      questions: JsonRecord;
    }>(seenBody);
    expect(body.state.cycle.poolCount).toBe(5);
    expect(Object.keys(body.state.pools)).toEqual(["p0", "p1", "p2", "p3", "p4"]);
    expect(body.questions).toHaveProperty("p0__drain_risk");
    expect(body.questions).toHaveProperty("p4__spike_exhaustion");
    expect(body.questions).not.toHaveProperty("p4__alert_severity");
    expect(body.questions).not.toHaveProperty("p0__proposal_sanity");
    const fullBody = parseJson<{
      state: {
        units: JsonRecord;
        pools: { p0: { pool: JsonRecord; heuristic: JsonRecord } };
      };
    }>(seenBody);
    expect(fullBody.state.units.volatilityStddevBins).toBeDefined();
    expect(fullBody.state.pools.p0.heuristic.volatilityStddevBins).toBe(1.5);
    expect(fullBody.state.pools.p0.heuristic.netDriftBins).toBe(2);
    expect(fullBody.state.pools.p0.heuristic.feeIlRatio).toBe(2);
    expect(fullBody.state.pools.p0.heuristic.volumeAuthenticity).toBe(0.9);
    expect(fullBody.state.pools.p0.heuristic.binUtilization).toBe(0.5);
  });

  it("shares one requestId and reservation timestamp across a batch chunk", async () => {
    const fetchImpl: FetchLike = async (_input, init) => {
      // SAFETY: service serializes a JSON string body.
      const body = parseJson<{ state: { pools: JsonRecord } }>(init?.body as string);
      const answers: Record<string, JsonValue> = {};
      for (const prefix of Object.keys(body.state.pools)) {
        Object.assign(answers, baseAnswers({}, `${prefix}__`));
      }
      return okResponse(answers);
    };
    const pools = [
      makeSystemOnePool({ poolAddress: "PoolRequestId11111111111111111111111111111" }),
      makeSystemOnePool({ poolAddress: "PoolRequestId21111111111111111111111111111" }),
    ];
    const reservedAt = Date.parse("2026-12-19T12:00:00.000Z");
    const outcome = await consultSystemOneBatch(pools, cloudflareConfig, {
      fetchImpl,
      nowMs: reservedAt,
    });
    expect(outcome.results).toHaveLength(2);
    expect(outcome.results.every((result) => result.ok)).toBe(true);
    const requestId = outcome.results[0]?.requestId;
    expect(requestId).toBeTruthy();
    expect(outcome.results.every((result) => result.requestId === requestId)).toBe(true);
    expect(outcome.results.every((result) => result.budgetReservedAtMs === reservedAt)).toBe(true);
  });

  it("auto-chunks 11 pools differently for Clef-2 (10+1 calls) vs Gemini Decision 2 (1 call)", async () => {
    function batchFetch(counter: { calls: number }): FetchLike {
      return async (_input, init) => {
        counter.calls += 1;
        // SAFETY: service serializes a JSON string body.
        const body = parseJson<{ state: { pools: JsonRecord } }>(init?.body as string);
        const answers: Record<string, JsonValue> = {};
        for (const prefix of Object.keys(body.state.pools)) {
          Object.assign(answers, baseAnswers({}, `${prefix}__`));
        }
        return okResponse(answers);
      };
    }
    const pools = Array.from({ length: 11 }, (_v, index) =>
      makeSystemOnePool({ poolAddress: `PoolChunk${index}11111111111111111111111111111` }),
    );
    const cfCounter = { calls: 0 };
    const cfOutcome = await consultSystemOneBatch(pools, cloudflareConfig, {
      fetchImpl: batchFetch(cfCounter),
    });
    expect(cfCounter.calls).toBe(2);
    expect(cfOutcome.results.every((result) => result.ok)).toBe(true);

    resetSystemOneGateForTest();
    resetSystemOneBudgetForTest();
    const geminiCounter = { calls: 0 };
    const geminiOutcome = await consultSystemOneBatch(
      pools,
      {
        systemOneEnabled: true,
        systemOneProvider: "gemini-decisions",
        systemOneModel: "gemini-decision-2",
        geminiApiKey: "gem",
      },
      { fetchImpl: batchFetch(geminiCounter) },
    );
    expect(geminiCounter.calls).toBe(1);
    expect(geminiOutcome.results.every((result) => result.ok)).toBe(true);
  });

  // oxlint-disable-next-line complexity -- coarse cache-key + quota/budget assertions share one fixture.
  it("coarse cache key ignores 1-bin ticks and degrades fail-open on quota/budget", async () => {
    const base = systemOneCacheKey({
      provider: "cloudflare-workers-ai",
      model: "clef-2",
      poolAddress: "poolCoarse",
      statsSource: "datapi",
      netDriftBins: 7,
      volatilityStddev: 1.1,
      binUtilizationKnown: true,
      feeIlRatioKnown: true,
      volumeAuthenticityKnown: true,
    });
    const oneBinTick = systemOneCacheKey({
      provider: "cloudflare-workers-ai",
      model: "clef-2",
      poolAddress: "poolCoarse",
      statsSource: "datapi",
      netDriftBins: 6,
      volatilityStddev: 1.1,
      binUtilizationKnown: true,
      feeIlRatioKnown: true,
      volumeAuthenticityKnown: true,
    });
    expect(oneBinTick).toBe(base);

    let calls = 0;
    const fetchImpl: FetchLike = async (_input, init) => {
      calls += 1;
      // SAFETY: service serializes a JSON string body.
      const body = parseJson<{ state: { pools: JsonRecord } }>(init?.body as string);
      const answers: Record<string, JsonValue> = {};
      for (const prefix of Object.keys(body.state.pools)) {
        Object.assign(answers, baseAnswers({}, `${prefix}__`));
      }
      return okResponse(answers);
    };
    const pools = Array.from({ length: 11 }, (_v, index) =>
      makeSystemOnePool({ poolAddress: `PoolBudget${index}1111111111111111111111111111` }),
    );
    const quotaOutcome = await consultSystemOneBatch(
      pools,
      { ...cloudflareConfig, systemOneMaxCallsPerHour: 1 },
      { fetchImpl },
    );
    expect(calls).toBe(1);
    expect(quotaOutcome.results[0]?.ok).toBe(true);
    expect(quotaOutcome.results[10]?.ok).toBe(false);
    expect(quotaOutcome.results[10]?.failure).toBe("budget");

    resetSystemOneGateForTest();
    resetSystemOneBudgetForTest();
    calls = 0;
    const tinyCapOutcome = await consultSystemOneBatch(
      pools.slice(0, 2),
      {
        ...cloudflareConfig,
        systemOneMaxQuestionsPerCall: 10,
        systemOneMaxCallsPerHour: 100,
        systemOneDailyBudgetUsd: 0.000_001,
      },
      { fetchImpl },
    );
    expect(calls).toBe(0);
    expect(tinyCapOutcome.calls).toBe(0);
    expect(tinyCapOutcome.results[0]?.ok).toBe(false);
    expect(tinyCapOutcome.results[0]?.failure).toBe("budget");
    expect(tinyCapOutcome.results[0]?.providerAttempted).toBe(false);
    expect(tinyCapOutcome.results[0]?.estimatedCostUsd).toBeNull();
    expect(tinyCapOutcome.estimatedCostUsd).toBeNull();

    // First request fits the remaining allowance; the second exceeds it.
    resetSystemOneGateForTest();
    resetSystemOneBudgetForTest();
    const probeOutcome = await consultSystemOneBatch(
      pools.slice(0, 1),
      {
        ...cloudflareConfig,
        systemOneMaxQuestionsPerCall: 10,
        systemOneMaxCallsPerHour: 100,
        systemOneDailyBudgetUsd: 5,
      },
      { fetchImpl },
    );
    const singleCallCost = probeOutcome.results[0]?.estimatedCostUsd ?? null;
    expect(singleCallCost).not.toBeNull();
    expect(singleCallCost!).toBeGreaterThan(0);
    resetSystemOneGateForTest();
    resetSystemOneBudgetForTest();
    calls = 0;
    const budgetOutcome = await consultSystemOneBatch(
      pools.slice(0, 2),
      {
        ...cloudflareConfig,
        systemOneMaxQuestionsPerCall: 10,
        systemOneMaxCallsPerHour: 100,
        systemOneDailyBudgetUsd: singleCallCost! * 1.5,
      },
      { fetchImpl },
    );
    expect(calls).toBe(1);
    expect(budgetOutcome.results[0]?.ok).toBe(true);
    expect(budgetOutcome.results[1]?.ok).toBe(false);
    expect(budgetOutcome.results[1]?.failure).toBe("budget");
    expect(budgetOutcome.results[1]?.estimatedCostUsd).toBeNull();
  });

  it("enforces question/context limits on singleton paths with explicit limit failures", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      return cloudflareResponse(baseAnswers());
    };
    const tooFewQuestions = await consultSystemOneJudgments(
      makeSystemOnePool(),
      {
        ...cloudflareConfig,
        systemOneMaxQuestionsPerCall: 1,
      },
      { fetchImpl },
    );
    expect(tooFewQuestions.ok).toBe(false);
    expect(tooFewQuestions.failure).toBe("limit");
    expect(tooFewQuestions.providerAttempted).toBe(false);
    expect(calls).toBe(0);

    const tooSmallContext = await consultSystemOneJudgments(
      makeSystemOnePool(),
      {
        ...cloudflareConfig,
        systemOneMaxContextTokens: 1,
      },
      { fetchImpl },
    );
    expect(tooSmallContext.ok).toBe(false);
    expect(tooSmallContext.failure).toBe("limit");
    expect(calls).toBe(0);

    const batchLimit = await consultSystemOneBatch(
      [
        makeSystemOnePool(),
        makeSystemOnePool({ poolAddress: "PoolLimit211111111111111111111111111111111" }),
      ],
      { ...cloudflareConfig, systemOneMaxQuestionsPerCall: 1 },
      { fetchImpl },
    );
    expect(batchLimit.calls).toBe(0);
    expect(batchLimit.results.every((result) => result.failure === "limit")).toBe(true);
    expect(calls).toBe(0);
  });

  it("retains the charged estimate on failed attempted calls", async () => {
    const malformed = await consultSystemOneJudgments(makeSystemOnePool(), cloudflareConfig, {
      fetchImpl: async () =>
        new Response(JSON.stringify({ answers: {} }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });
    expect(malformed.ok).toBe(false);
    expect(malformed.failure).toBe("invalid");
    expect(malformed.providerAttempted).toBe(true);
    expect(malformed.estimatedCostUsd).not.toBeNull();
    expect(malformed.estimatedCostUsd!).toBeGreaterThan(0);
  });

  it("exposes the proposal sanity annotation helper (advisory only)", () => {
    expect(annotateSystemOneProposalSanity({ proposalSanityNoul: 0.9 }).advisory).toBe(false);
    const low = annotateSystemOneProposalSanity({ proposalSanityNoul: 0.2 });
    expect(low.advisory).toBe(true);
    expect(low.annotation).toContain("[systemone-proposal-sanity]");
    expect(annotateSystemOneProposalSanity({ proposalSanityNoul: null }).annotation).toContain(
      "unavailable",
    );
    expect(disabledJudgments("invalid").failure).toBe("invalid");
  });
});

describe("SQLite persistence + prism systemone report E2E", () => {
  it("stores verdicts, links closed positions, and computes exact Brier/buckets/PF lift", async () => {
    // The close-annotation hook is registered by the advisory plugin host.
    createSystemOneAdvisoryHost();
    const dir = mkdtempSync(join(tmpdir(), "prism-systemone-e2e-"));
    const dbPath = join(dir, "prism.db");
    const now = Date.now();
    const db = createDatabase(dbPath);
    db.close();
    try {
      const samples = [
        {
          positionId: "pos-s1",
          cycleId: "cycle-s1",
          poolAddress: "PoolOne11111111111111111111111111111111111",
          pnl: 10,
          stress: 0.9,
          drain: 0.9,
          wash: 0.1,
          spike: 0,
        },
        {
          positionId: "pos-s2",
          cycleId: "cycle-s2",
          poolAddress: "PoolTwo11111111111111111111111111111111111",
          pnl: -2,
          stress: 0.7,
          drain: 0.7,
          wash: 0.1,
          spike: 0,
        },
        {
          positionId: "pos-s3",
          cycleId: "cycle-s3",
          poolAddress: "PoolThree1111111111111111111111111111111111",
          pnl: -4,
          stress: 0.2,
          drain: 0.2,
          wash: 0.1,
          spike: 0,
        },
        {
          positionId: "pos-s4",
          cycleId: "cycle-s4",
          poolAddress: "PoolFour11111111111111111111111111111111111",
          pnl: -3,
          stress: 0.1,
          drain: 0.1,
          wash: 0.1,
          spike: 0,
        },
      ];
      const effect = Effect.gen(function* () {
        const dbService = yield* DbService;
        const saveVerdict = dbService.saveSystemOneVerdict;
        const link = dbService.linkSystemOneVerdictsToPosition;
        if (saveVerdict === undefined || link === undefined) {
          throw new Error("System One persistence methods missing from DbApi");
        }
        for (const sample of samples) {
          yield* dbService.savePosition(
            makePosition({
              positionId: sample.positionId,
              poolAddress: sample.poolAddress,
              tokenXSymbol: "SOL",
              tokenYSymbol: "USDC",
              depositedUsd: 100,
              currentValueUsd: 100 + sample.pnl,
              timestamp: now - 3_600_000,
              closedAt: now - 60_000,
              realizedPnlUsd: sample.pnl,
              realizedPnlSol: 0.01,
              paperExitedAt: null,
            }),
          );
          const judgments = {
            drainRiskNoul: sample.drain,
            washManipulationNoul: sample.wash,
            spikeExhaustionNoul: sample.spike,
            regimeStressNoul: sample.stress,
            ok: true,
          };
          const verdictId = yield* saveVerdict({
            timestamp: now - 5_000,
            cycleId: sample.cycleId,
            poolAddress: sample.poolAddress,
            positionId: null,
            provider: "cloudflare-workers-ai",
            model: "clef-2",
            contractVersion: "2026-12-20.v3",
            statsSource: "datapi",
            feesMeasured: true,
            fromCache: false,
            cacheAgeMs: null,
            judgmentsJson: JSON.stringify(judgments),
            failure: null,
            estimatedCostUsd: 0.001,
            halveApplied: false,
            stressScore: sample.stress,
            threshold: 0.35,
            providerAttempted: true,
          });
          const linked = yield* link({
            verdictId,
            positionId: sample.positionId,
          });
          if (linked !== 1) throw new Error(`expected 1 linked verdict, got ${linked}`);
        }
      });
      await Effect.runPromise(effect.pipe(Effect.provide(DbLive(dbPath))));

      // CLI report E2E (spawns the real CLI against the real SQLite DB).
      const isolatedHome = join(dir, "home");
      const env = {
        ...process.env,
        NO_COLOR: "1",
        HOME: isolatedHome,
        PRISM_CONFIG_DIR: join(isolatedHome, ".config", "prism"),
        PRISM_DATA_DIR: join(isolatedHome, ".local", "share", "prism"),
        PRISM_INSTALL_DIR: join(isolatedHome, "install"),
        SQLITE_DB_PATH: dbPath,
      };
      const cliResult = Bun.spawnSync(
        [
          process.execPath,
          CLI,
          "systemone",
          "report",
          "--json",
          "--days",
          "30",
          "--min-samples",
          "4",
          "--db",
          dbPath,
        ],
        { env, stdout: "pipe", stderr: "pipe", timeout: 60_000 },
      );
      expect(cliResult.exitCode, decodeBytes(cliResult.stderr)).toBe(0);
      const parsed = parseJson<{
        readonly ok: boolean;
        readonly report: SystemOneReport;
        readonly brier: SystemOneReport["brier"];
        readonly readyForPromotion: boolean;
      }>(decodeBytes(cliResult.stdout));
      expect(parsed.ok).toBe(true);
      const report = parsed.report;
      expect(report.verdicts.total).toBe(4);
      expect(report.verdicts.failed).toBe(0);
      expect(report.verdicts.estimatedSpendUsd).toBeCloseTo(0.004, 6);
      expect(report.coverage.closedLinked).toBe(4);
      expect(report.coverage.closedPositionsInWindow).toBe(4);
      expect(report.coverage.coverageRate).toBe(1);
      expect(report.coverage.verdictLinkageRate).toBe(1);
      // The label pipeline is wired (linking these already-closed positions
      // stamped verdicts) but no pool snapshots exist, so every label is
      // unknown: calibration is unavailable, never fabricated from PnL.
      expect(report.calibration.available).toBe(false);
      expect(report.calibration.pipelineWired).toBe(true);
      expect(report.calibration.reason).toContain("wired but");
      expect(report.calibration.reason).toContain("unavailable");
      expect(report.brier.drain_risk).toBeNull();
      expect(report.brier.wash_manipulation).toBeNull();
      expect(report.brier.spike_exhaustion).toBeNull();
      expect(report.brier.regime_stress).toBeNull();
      expect(parsed.brier.regime_stress).toBeNull();
      expect(report.reliability.drain_risk.every((bucket) => bucket.count === 0)).toBe(true);

      expect(report.expectancy.high.count).toBe(2);
      expect(report.expectancy.high.winRate).toBeCloseTo(0.5, 10);
      expect(report.expectancy.high.profitFactor).toBeCloseTo(5, 10);
      expect(report.expectancy.high.netPnlUsd).toBeCloseTo(8, 10);
      expect(report.expectancy.low.count).toBe(2);
      expect(report.expectancy.low.winRate).toBeCloseTo(0, 10);
      expect(report.expectancy.low.profitFactor).toBeCloseTo(0, 10);
      expect(report.expectancy.low.netPnlUsd).toBeCloseTo(-7, 10);
      expect(report.expectancy.lift.netPnlUsdDelta).toBeCloseTo(15, 10);
      expect(report.expectancy.lift.winRateDelta).toBeCloseTo(0.5, 10);
      // Sound promotion gate: 2-vs-2 samples (per-cohort floor is 10) and no
      // calibration labels can never promote, however good the lift looks.
      expect(report.promotionChecks.perCohortMinSamples).toBe(false);
      expect(report.promotionChecks.calibrationAvailable).toBe(false);
      expect(report.promotionChecks.brierBeatsBaseRate).toBe(false);
      expect(report.readyForPromotion).toBe(false);
      expect(parsed.readyForPromotion).toBe(false);

      // Pure builder matches CLI (verification artifact is repeated in JSON).
      // Pin the pure report clock well away from UTC midnight so spendToday
      // never depends on when this test runs.
      const fixedNow = Date.parse("2026-12-18T12:00:00.000Z");
      const rows: ReadonlyArray<SystemOneReportVerdictRow> = [
        {
          id: 1,
          timestamp: fixedNow - 5_000,
          poolAddress: samples[0]!.poolAddress,
          positionId: samples[0]!.positionId,
          provider: "cloudflare-workers-ai",
          model: "clef-2",
          contractVersion: "2026-12-20.v3",
          fromCache: false,
          failure: null,
          estimatedCostUsd: 0.001,
          judgmentsJson: JSON.stringify({
            drainRiskNoul: 0.9,
            washManipulationNoul: 0.1,
            spikeExhaustionNoul: 0,
            regimeStressNoul: 0.9,
          }),
          stressScore: 0.9,
          threshold: 0.35,
          halveApplied: false,
          position: {
            realizedPnlUsd: 10,
            realizedPnlSol: 0.01,
            openedAt: fixedNow - 3_600_000,
            closedAt: fixedNow - 60_000,
            exitReason: null,
            positionMode: null,
            depositedUsd: 100,
          },
        },
      ];
      const oneSample = await buildSystemOneReportKernel(rows, {
        days: 30,
        minSamples: 1,
        threshold: 0.35,
        dailyBudgetUsd: 5,
        nowMs: fixedNow,
      });
      expect(oneSample.calibration.available).toBe(false);
      expect(oneSample.brier.regime_stress).toBeNull();

      // Observed event labels calibrate against the event they predict.
      const labelledRows: ReadonlyArray<SystemOneReportVerdictRow> = [
        {
          ...rows[0]!,
          observedEvents: { drainRisk: true, washManipulation: false, spikeExhaustion: false },
        },
      ];
      const labelled = await buildSystemOneReportKernel(labelledRows, {
        days: 30,
        minSamples: 1,
        threshold: 0.35,
        dailyBudgetUsd: 5,
        nowMs: fixedNow,
      });
      expect(labelled.calibration.available).toBe(true);
      expect(labelled.brier.drain_risk).toBeCloseTo(0.01, 10);
      expect(labelled.brier.wash_manipulation).toBeCloseTo(0.01, 10);
      expect(labelled.brier.spike_exhaustion).toBeCloseTo(0, 10);
      expect(labelled.brier.regime_stress).toBeCloseTo(0.01, 10);

      // Cached verdicts never add to window/today spend; local refusals are excluded.
      const cachedRow: SystemOneReportVerdictRow = {
        ...rows[0]!,
        timestamp: fixedNow - 1_000,
        fromCache: true,
        estimatedCostUsd: 0.25,
      };
      const localRow: SystemOneReportVerdictRow = {
        ...rows[0]!,
        timestamp: fixedNow - 500,
        fromCache: false,
        providerAttempted: false,
        failure: "budget",
        estimatedCostUsd: 0.1,
      };
      const spendReport = await buildSystemOneReportKernel([rows[0]!, cachedRow, localRow], {
        days: 30,
        minSamples: 1,
        threshold: 0.35,
        dailyBudgetUsd: 5,
        nowMs: fixedNow,
      });
      expect(spendReport.verdicts.estimatedSpendUsd).toBeCloseTo(0.001, 10);
      expect(spendReport.verdicts.spendTodayUsd).toBeCloseTo(0.001, 10);
      expect(spendReport.verdicts.total).toBe(2);
      expect(spendReport.verdicts.localSkips).toBe(1);
      expect(spendReport.verdicts.cacheHits).toBe(1);

      // Durable reservations are charged once at their full cost; surviving
      // per-pool verdict shares for the same request are not added on top.
      const reservedRow: SystemOneReportVerdictRow = {
        ...rows[0]!,
        id: 9,
        requestId: "req-reserved",
        estimatedCostUsd: 0.0004,
      };
      const reservationReport = await buildSystemOneReportKernel([reservedRow], {
        days: 30,
        minSamples: 1,
        threshold: 0.35,
        dailyBudgetUsd: 5,
        nowMs: fixedNow,
        reservations: [
          { requestId: "req-reserved", reservedAtMs: fixedNow - 1_000, estimatedCostUsd: 0.01 },
        ],
      });
      expect(reservationReport.verdicts.estimatedSpendUsd).toBeCloseTo(0.01, 10);
      expect(reservationReport.verdicts.spendTodayUsd).toBeCloseTo(0.01, 10);
      const yesterdayReport = await buildSystemOneReportKernel([reservedRow], {
        days: 30,
        minSamples: 1,
        threshold: 0.35,
        dailyBudgetUsd: 5,
        nowMs: fixedNow,
        reservations: [
          {
            requestId: "req-reserved",
            reservedAtMs: fixedNow - 36 * 3_600_000,
            estimatedCostUsd: 0.01,
          },
        ],
      });
      expect(yesterdayReport.verdicts.estimatedSpendUsd).toBeCloseTo(0.01, 10);
      expect(yesterdayReport.verdicts.spendTodayUsd).toBe(0);

      // Lossless cohorts produce a null (not NaN) profit-factor delta.
      const winRows: ReadonlyArray<SystemOneReportVerdictRow> = [
        {
          ...rows[0]!,
          id: 1,
          positionId: "pos-win-high",
          stressScore: 0.9,
          judgmentsJson: JSON.stringify({ regimeStressNoul: 0.9 }),
          position: { ...rows[0]!.position!, realizedPnlUsd: 10 },
        },
        {
          ...rows[0]!,
          id: 2,
          positionId: "pos-win-low",
          stressScore: 0.1,
          judgmentsJson: JSON.stringify({ regimeStressNoul: 0.1 }),
          position: { ...rows[0]!.position!, realizedPnlUsd: 1 },
        },
      ];
      const lossless = await buildSystemOneReportKernel(winRows, {
        days: 30,
        minSamples: 2,
        threshold: 0.35,
        dailyBudgetUsd: 5,
        nowMs: fixedNow,
      });
      expect(lossless.expectancy.high.profitFactor).toBeNull();
      expect(lossless.expectancy.low.profitFactor).toBeNull();
      expect(lossless.expectancy.lift.profitFactorDelta).toBeNull();
      expect(Number.isNaN(lossless.expectancy.lift.profitFactorDelta)).toBe(false);

      // Chunked retention pruning removes old rows.
      const pruneEffect = Effect.gen(function* () {
        const dbService = yield* DbService;
        const saveVerdict = dbService.saveSystemOneVerdict;
        const prune = dbService.pruneSystemOneVerdicts;
        if (saveVerdict === undefined || prune === undefined) {
          throw new Error("System One prune method missing");
        }
        yield* saveVerdict({
          timestamp: now - 120 * 86_400_000,
          cycleId: "old-cycle",
          poolAddress: "OldPool111111111111111111111111111111111111",
          positionId: null,
          provider: "cloudflare-workers-ai",
          model: "clef-2",
          contractVersion: "2026-12-20.v3",
          statsSource: "datapi",
          feesMeasured: true,
          fromCache: false,
          cacheAgeMs: null,
          judgmentsJson: "{}",
          failure: null,
          estimatedCostUsd: 0,
          halveApplied: false,
          stressScore: null,
          threshold: null,
          providerAttempted: true,
        });
        return yield* prune(now - 90 * 86_400_000, 2);
      });
      const pruned = await Effect.runPromise(pruneEffect.pipe(Effect.provide(DbLive(dbPath))));
      expect(pruned).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
