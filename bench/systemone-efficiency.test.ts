// oxlint-disable anti-slop/no-shape-in-symbol-names -- contract fixes deposit_shape_clear.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Effect } from "effect";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonValue } from "../engine/types.js";
import {
  SYSTEMONE_DISABLED,
  SYSTEMONE_POOL_QUESTION_IDS,
  buildSystemOneBatchRequest,
  buildSystemOneSingleRequest,
  selectSystemOneQuestionsForPool,
  type SystemOneJudgments,
  type SystemOnePoolState,
  type SystemOneQuestionId,
} from "../engine/systemone-contract.js";
import { resolveSystemOneModelCapabilities } from "../engine/systemone-models.js";
import {
  buildSystemOneEnvelope,
  consultSystemOneBatch,
  consultSystemOneJudgments,
  planSystemOneBatchChunks,
  resolveSystemOneTarget,
  type SystemOneConfigLike,
} from "../engine/systemone-service.js";
import {
  hydrateSystemOneVerdictCacheFromRecords,
  resetSystemOneGateForTest,
  resetSystemOneVerdictCacheForTest,
  systemOneCacheKey,
  systemOneCachedVerdict,
  systemOneCachedVerdictWithAge,
  systemOneStoreVerdict,
  type SystemOneCacheKeyInput,
} from "../engine/systemone-gate.js";
import {
  hydrateSystemOneIfEnabled,
  persistSystemOneVerdict,
} from "../engine/cycle/systemone-runtime.js";
import { createDatabase } from "../engine/db.js";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { checkSystemOneReportSchema } from "../engine/systemone-report.js";
import { isolateSystemOneEnv } from "./helpers.js";
import type { FetchLike } from "../engine/token-risk-service.js";

const CLI = join(fileURLToPath(new URL("..", import.meta.url)), "cli", "index.ts");

type JsonRecord = { readonly [key: string]: JsonValue };

function parseJson<T>(text: string): T {
  // SAFETY: callers assert the fields they read from this test-controlled JSON.
  return JSON.parse(text) as T;
}

function asRecord(value: JsonValue): JsonRecord | null {
  if (value === null || Object.prototype.toString.call(value) !== "[object Object]") return null;
  // SAFETY: the object-tag check above establishes a JSON object map.
  return value as JsonRecord;
}

function decodeBytes(value: Uint8Array): string {
  return new TextDecoder().decode(value);
}

function makePoolState(index = 0, overrides: Partial<SystemOnePoolState> = {}): SystemOnePoolState {
  return {
    poolAddress: `PoolMeasure${index}111111111111111111111111111`,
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

const CORE_QUESTION_IDS: ReadonlyArray<SystemOneQuestionId> = [
  "deposit_pick",
  "deposit_shape_clear",
  "toxic_flow",
  "drain_risk",
  "wash_manipulation",
  "spike_exhaustion",
];

const CLOUDFLARE_CONFIG: SystemOneConfigLike = {
  systemOneEnabled: true,
  systemOneProvider: "cloudflare-workers-ai",
  systemOneModel: "clef-2",
  cloudflareAccountId: "acct",
  cloudflareApiToken: "tok",
};

function requestBodyText(init: RequestInit | undefined): string {
  // SAFETY: the service under test always serializes a JSON string body.
  return init?.body as string;
}

function answerForQuestionKey(key: string): JsonValue {
  if (key.endsWith("deposit_pick")) {
    return { type: "choice", choice: "curve", confidence: 0.9 };
  }
  if (key.endsWith("alert_severity")) {
    return { type: "choice", choice: "info" };
  }
  return { type: "noul", noul: 0.05 };
}

let restoreSystemOneEnv: (() => void) | undefined;

beforeEach(() => {
  restoreSystemOneEnv = isolateSystemOneEnv();
  resetSystemOneGateForTest();
  resetSystemOneVerdictCacheForTest();
});

afterEach(() => {
  restoreSystemOneEnv?.();
  restoreSystemOneEnv = undefined;
  resetSystemOneGateForTest();
  resetSystemOneVerdictCacheForTest();
});

describe("System One context-scoped question selection", () => {
  it("selects core regime questions by default and conditional questions only when relevant", () => {
    const inRangeVerified = makePoolState(0, {
      oorState: "in_range",
      freezeDisabled: true,
      isVerified: true,
    });
    expect(selectSystemOneQuestionsForPool(inRangeVerified)).toEqual(CORE_QUESTION_IDS);
    expect(selectSystemOneQuestionsForPool(inRangeVerified, { includeRotation: true })).toEqual([
      ...CORE_QUESTION_IDS,
      "rotation_worth_churn",
    ]);

    const outOfRange = selectSystemOneQuestionsForPool({
      ...inRangeVerified,
      oorState: "out_of_range",
    });
    expect(outOfRange).toHaveLength(8);
    expect(outOfRange).toEqual(expect.arrayContaining(["recovery_hold", "oor_mean_revert"]));

    const freezeUnverified = selectSystemOneQuestionsForPool({
      ...inRangeVerified,
      freezeDisabled: false,
      isVerified: false,
    });
    expect(freezeUnverified).toContain("token_legit_ambiguous");
    expect(freezeUnverified).toHaveLength(7);
    expect(
      selectSystemOneQuestionsForPool({
        ...inRangeVerified,
        freezeDisabled: false,
        isVerified: true,
      }),
    ).not.toContain("token_legit_ambiguous");
    expect(
      selectSystemOneQuestionsForPool({
        ...inRangeVerified,
        freezeDisabled: null,
        isVerified: false,
      }),
    ).not.toContain("token_legit_ambiguous");

    expect(selectSystemOneQuestionsForPool(inRangeVerified, { includeProposal: true })).toContain(
      "proposal_sanity",
    );
    expect(selectSystemOneQuestionsForPool(inRangeVerified, { includeAlert: true })).toContain(
      "alert_severity",
    );
    expect(selectSystemOneQuestionsForPool(inRangeVerified)).not.toContain("proposal_sanity");
    expect(selectSystemOneQuestionsForPool(inRangeVerified)).not.toContain("alert_severity");

    const request = buildSystemOneSingleRequest(inRangeVerified, "clef-2");
    const requestRecord = asRecord(request);
    const questions = asRecord(requestRecord?.questions ?? null);
    expect(questions).not.toBeNull();
    expect(Object.keys(questions ?? {}).sort()).toEqual([...CORE_QUESTION_IDS].sort());
    expect(questions).not.toHaveProperty("recovery_hold");
    expect(questions).not.toHaveProperty("proposal_sanity");
  });

  it("strictly validates requested questions and leaves unrequested answers null", async () => {
    const pool = makePoolState(7, { oorState: "out_of_range" });
    let firstBodyQuestions: ReadonlyArray<string> = [];
    const fetchImpl: FetchLike = async (_input, init) => {
      const body = parseJson<{ readonly questions: JsonRecord }>(requestBodyText(init));
      firstBodyQuestions = Object.keys(body.questions);
      const answers: Record<string, JsonValue> = {};
      for (const key of firstBodyQuestions) answers[key] = answerForQuestionKey(key);
      // Unrequested extras are ignored, never surfaced.
      answers.alert_severity = { type: "choice", choice: "critical" };
      return new Response(JSON.stringify({ answers }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const out = await consultSystemOneJudgments(pool, CLOUDFLARE_CONFIG, { fetchImpl });
    expect(out.ok).toBe(true);
    expect(firstBodyQuestions).toHaveLength(8);
    expect(firstBodyQuestions).toEqual(
      expect.arrayContaining(["recovery_hold", "oor_mean_revert"]),
    );
    expect(out.recoveryHoldNoul).toBe(0.05);
    expect(out.oorMeanRevertNoul).toBe(0.05);
    expect(out.alertSeverity).toBeNull();

    resetSystemOneGateForTest();
    const missing: FetchLike = async (_input, init) => {
      const body = parseJson<{ readonly questions: JsonRecord }>(requestBodyText(init));
      const answers: Record<string, JsonValue> = {};
      for (const key of Object.keys(body.questions)) {
        if (key === "recovery_hold") continue;
        answers[key] = answerForQuestionKey(key);
      }
      return new Response(JSON.stringify({ answers }), { status: 200 });
    };
    const invalid = await consultSystemOneJudgments(pool, CLOUDFLARE_CONFIG, {
      fetchImpl: missing,
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.failure).toBe("invalid");
  });
});

describe("System One batch packing and payload efficiency", () => {
  it("packs 10 in-range pools into one 64-question Clef-2 call", async () => {
    const pools = Array.from({ length: 10 }, (_value, index) => makePoolState(index));
    const caps = resolveSystemOneModelCapabilities("cloudflare-workers-ai", "clef-2");
    const plan = planSystemOneBatchChunks(pools, caps, 1_700_000_000_000, "clef-2");
    expect(plan).toHaveLength(1);
    expect(plan[0]?.poolIndices).toHaveLength(10);
    expect(plan[0]?.questionCount).toBe(60);

    let calls = 0;
    const fetchImpl: FetchLike = async (_input, init) => {
      calls += 1;
      const body = parseJson<{ readonly questions: JsonRecord }>(requestBodyText(init));
      const answers: Record<string, JsonValue> = {};
      for (const key of Object.keys(body.questions)) answers[key] = answerForQuestionKey(key);
      return new Response(JSON.stringify({ answers }), { status: 200 });
    };
    const outcome = await consultSystemOneBatch(pools, CLOUDFLARE_CONFIG, { fetchImpl });
    expect(calls).toBe(1);
    expect(outcome.calls).toBe(1);
    expect(outcome.results).toHaveLength(10);
    expect(outcome.results.every((result) => result.ok)).toBe(true);
  });

  it("reduces the 5-pool Clef-2 batch payload by >=45% vs the 12-question baseline", () => {
    const pools = Array.from({ length: 5 }, (_value, index) => makePoolState(index));
    const payload = buildSystemOneBatchRequest(pools, "clef-2", 1_700_000_000_000);
    const bytes = Buffer.byteLength(JSON.stringify(payload));
    const caps = resolveSystemOneModelCapabilities("cloudflare-workers-ai", "clef-2");
    const target = resolveSystemOneTarget(CLOUDFLARE_CONFIG);
    const envelope = buildSystemOneEnvelope({
      target,
      caps,
      contractPayload: payload,
      questionCount: pools.length * CORE_QUESTION_IDS.length,
    });
    // Measured on origin/main for the identical 5-pool fixture (12 questions/pool, verbose state).
    const baselineBytes = 16_100;
    const baselineTokens = 4_025;
    const byteReduction = 1 - bytes / baselineBytes;
    const tokenReduction = 1 - envelope.estimatedInputTokens / baselineTokens;
    expect(byteReduction).toBeGreaterThanOrEqual(0.45);
    expect(tokenReduction).toBeGreaterThanOrEqual(0.45);
  });

  // oxlint-disable-next-line complexity -- nested payload unwrap assertions share one fixture.
  it("keeps measured-only nulls explicit and emits units only for present fields", () => {
    const payload = buildSystemOneBatchRequest(
      [
        makePoolState(0, {
          statsSource: "geckoterminal",
          feeIlRatioKnown: false,
          volumeAuthenticityKnown: false,
          fees24hUsd: 9_999,
          volume24hUsd: 123_456,
        }),
      ],
      "clef-2",
      1_700_000_000_000,
    );
    const record = asRecord(payload);
    const state = asRecord(record?.state ?? null);
    const units = asRecord(state?.units ?? null);
    expect(units).not.toHaveProperty("feeYieldWindows");
    expect(units).toHaveProperty("tvlUsd");
    const pools = asRecord(state?.pools ?? null);
    const p0 = asRecord(pools?.p0 ?? null);
    const pool = asRecord(p0?.pool ?? null);
    const heuristic = asRecord(p0?.heuristic ?? null);
    expect(pool?.fees24hUsd).toBeNull();
    expect(pool?.volume24hUsd).toBeNull();
    expect(heuristic?.feeIlRatio).toBeNull();
  });
});

describe("System One regime cache buckets", () => {
  function cacheKeyFor(state: Partial<SystemOneCacheKeyInput> = {}): string {
    return systemOneCacheKey({
      provider: "cloudflare-workers-ai",
      model: "clef-2",
      contractVersion: "v2",
      poolAddress: "poolRegime",
      statsSource: "datapi",
      volatilityStddev: 1,
      netDriftBins: 0,
      oorState: "in_range",
      ...state,
    });
  }

  it("stays stable under trivial jitter and busts on real regime transitions", () => {
    const jitterA = cacheKeyFor({ volatilityStddev: 2.1, netDriftBins: -2 });
    const jitterB = cacheKeyFor({ volatilityStddev: 5.8, netDriftBins: 2 });
    expect(jitterA).toBe(jitterB);
    expect(jitterA).toContain("|d0|v1|");

    // Volatility regime shift v0 -> v1.
    expect(cacheKeyFor({ volatilityStddev: 1.9 })).toContain("|v0|");
    expect(cacheKeyFor({ volatilityStddev: 2.0 })).toContain("|v1|");
    expect(cacheKeyFor({ volatilityStddev: 6.0 })).toContain("|v2|");
    expect(cacheKeyFor({ volatilityStddev: 15 })).toContain("|v3|");
    expect(cacheKeyFor({ volatilityStddev: 2.0 })).not.toBe(cacheKeyFor({ volatilityStddev: 1.9 }));

    // Drift regime shift d0 -> d-2/d+2 and saturation buckets.
    expect(cacheKeyFor({ netDriftBins: -10 })).toContain("|d-2|");
    expect(cacheKeyFor({ netDriftBins: 10 })).toContain("|d+2|");
    expect(cacheKeyFor({ netDriftBins: -25 })).toContain("|d-3|");
    expect(cacheKeyFor({ netDriftBins: 25 })).toContain("|d+3|");
    expect(cacheKeyFor({ netDriftBins: -10 })).not.toBe(cacheKeyFor({ netDriftBins: 0 }));

    // In-range -> out-of-range busts immediately.
    expect(cacheKeyFor({ oorState: "out_of_range" })).not.toBe(
      cacheKeyFor({ oorState: "in_range" }),
    );
  });
});

describe("System One shared local verdict cache", () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "prism-systemone-shared-"));
    path = join(dir, "cache", "verdicts.json");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const okJudgments: SystemOneJudgments = {
    ...SYSTEMONE_DISABLED,
    depositPick: "curve",
    depositConfidence: 0.9,
    regimeStressNoul: 0.42,
    ok: true,
    failure: null,
    requestId: null,
    budgetReservedAtMs: null,
  };

  function sharedKey(): string {
    return systemOneCacheKey({
      provider: "cloudflare-workers-ai",
      model: "clef-2",
      poolAddress: "poolShared",
      statsSource: "datapi",
      volatilityStddev: 1,
      netDriftBins: 0,
      oorState: "in_range",
    });
  }

  it("shares an unexpired verdict across profiles with 0600 permissions and enforces TTL", () => {
    const now = 1_000_000;
    const key = sharedKey();
    const ttlMs = 45 * 60_000;
    systemOneStoreVerdict(key, okJudgments, now, path);
    expect(existsSync(path)).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);

    // Profile B: fresh in-memory cache, reads the shared file on miss.
    resetSystemOneVerdictCacheForTest();
    const shared = systemOneCachedVerdictWithAge(key, now + 1_000, ttlMs, undefined, path);
    expect(shared?.judgments.ok).toBe(true);
    expect(shared?.judgments.regimeStressNoul).toBe(0.42);
    expect(shared?.ageMs).toBe(1_000);

    resetSystemOneVerdictCacheForTest();
    expect(systemOneCachedVerdictWithAge(key, now + ttlMs, ttlMs, undefined, path)).toBeNull();
  });

  it("reads the env-configured path and fails open on corrupt or unwritable files", () => {
    const now = 1_000_000;
    const ttlMs = 45 * 60_000;
    const key = sharedKey();
    process.env.SYSTEMONE_SHARED_CACHE_PATH = path;

    systemOneStoreVerdict(key, okJudgments, now);
    expect(existsSync(path)).toBe(true);
    resetSystemOneVerdictCacheForTest();
    expect(systemOneCachedVerdict(key, now + 500, ttlMs)).toEqual(okJudgments);

    // Corrupt file: lookup fails open (null), store rewrites a valid file without throwing.
    writeFileSync(path, "{not-json", { mode: 0o600 });
    resetSystemOneVerdictCacheForTest();
    expect(systemOneCachedVerdict(key, now + 500, ttlMs)).toBeNull();
    expect(() => systemOneStoreVerdict(key, okJudgments, now)).not.toThrow();
    resetSystemOneVerdictCacheForTest();
    expect(systemOneCachedVerdict(key, now + 500, ttlMs)).toEqual(okJudgments);

    // Unwritable path (parent is a regular file): store still keeps the in-memory LRU.
    const blocker = join(dir, "not-a-directory");
    writeFileSync(blocker, "x");
    const badPath = join(blocker, "cache.json");
    resetSystemOneVerdictCacheForTest();
    expect(() => systemOneStoreVerdict(key, okJudgments, now, badPath)).not.toThrow();
    expect(systemOneCachedVerdict(key, now, ttlMs, undefined, badPath)).toEqual(okJudgments);
  });
});

describe("System One startup cache hydration", () => {
  it("persists cacheKey in judgments_json and hydrates unexpired ok verdicts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-systemone-hydrate-"));
    const dbPath = join(dir, "prism.db");
    createDatabase(dbPath).close();
    try {
      const key = systemOneCacheKey({
        provider: "cloudflare-workers-ai",
        model: "clef-2",
        poolAddress: "poolHydrate",
        statsSource: "datapi",
      });
      const now = Date.now();
      const verdict: SystemOneJudgments = {
        ...SYSTEMONE_DISABLED,
        regimeStressNoul: 0.55,
        ok: true,
        failure: null,
        providerAttempted: true,
      };
      const effect = Effect.gen(function* () {
        const db = yield* DbService;
        yield* persistSystemOneVerdict(
          {
            db,
            cycleId: "cycle-hydrate",
            poolAddress: "poolHydrate",
            statsSource: "datapi",
            feesMeasured: true,
            fromCache: false,
            cacheAgeMs: null,
            judgments: verdict,
            halveApplied: false,
            threshold: 0.35,
            cacheKey: key,
          },
          CLOUDFLARE_CONFIG,
        );
        const rows = db.getSystemOneVerdicts === undefined ? [] : yield* db.getSystemOneVerdicts(0);
        resetSystemOneVerdictCacheForTest();
        const state = {
          budgetHydrated: false,
          breakerRestored: false,
          verdictCacheHydrated: false,
        };
        yield* hydrateSystemOneIfEnabled(db, state, true, 45 * 60_000);
        return { rows, state, cached: systemOneCachedVerdict(key, Date.now()) };
      });
      const result = await Effect.runPromise(effect.pipe(Effect.provide(DbLive(dbPath))));
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0]?.judgmentsJson).toContain(gateKeyMarker(key));
      expect(result.state).toEqual({
        budgetHydrated: true,
        breakerRestored: true,
        verdictCacheHydrated: true,
      });
      expect(result.cached?.ok).toBe(true);
      expect(result.cached?.regimeStressNoul).toBe(0.55);

      // Expired or cache-consumed rows never hydrate.
      resetSystemOneVerdictCacheForTest();
      const expiredKey = sharedCacheKeyForExpiry();
      const hydrated = hydrateSystemOneVerdictCacheFromRecords(
        [
          {
            timestamp: now - 46 * 60_000,
            fromCache: false,
            failure: null,
            judgmentsJson: JSON.stringify({ ...verdict, cacheKey: expiredKey }),
          },
          {
            timestamp: now - 1_000,
            fromCache: true,
            failure: null,
            judgmentsJson: JSON.stringify({ ...verdict, cacheKey: expiredKey }),
          },
        ],
        { nowMs: now, ttlMs: 45 * 60_000 },
      );
      expect(hydrated).toBe(0);
      expect(systemOneCachedVerdict(expiredKey, now)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function gateKeyMarker(key: string): string {
  return `"cacheKey":"${key}"`;
}

function sharedCacheKeyForExpiry(): string {
  return systemOneCacheKey({
    provider: "cloudflare-workers-ai",
    model: "clef-2",
    poolAddress: "poolExpired",
    statsSource: "datapi",
  });
}

describe("prism systemone report schema guard", () => {
  function runCli(env: Record<string, string>, args: readonly string[]) {
    const result = Bun.spawnSync([process.execPath, CLI, ...args], {
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    return {
      exitCode: result.exitCode ?? 1,
      stdout: decodeBytes(result.stdout),
      stderr: decodeBytes(result.stderr),
    };
  }

  function isolatedEnv(home: string) {
    const childEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries({
      ...process.env,
      NO_COLOR: "1",
      HOME: home,
      PRISM_CONFIG_DIR: join(home, ".config", "prism"),
      PRISM_DATA_DIR: join(home, ".local", "share", "prism"),
      PRISM_INSTALL_DIR: join(home, "install"),
    })) {
      if (value !== undefined) childEnv[key] = value;
    }
    delete childEnv.SYSTEMONE_DAILY_BUDGET_USD;
    delete childEnv.SQLITE_DB_PATH;
    return childEnv;
  }

  it("reports a clean actionable message when systemone_budget_reservations is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-systemone-report-guard-"));
    try {
      const dbPath = join(dir, "old.db");
      createDatabase(dbPath).close();
      const db = new Database(dbPath);
      db.exec("DROP TABLE systemone_budget_reservations");
      db.close();
      expect(checkSystemOneReportSchema(dbPath)).toEqual({
        ready: false,
        missingTables: ["systemone_budget_reservations"],
      });

      const env = isolatedEnv(join(dir, "home"));
      const jsonResult = runCli(env, ["systemone", "report", "--json", "--db", dbPath]);
      expect(jsonResult.exitCode).toBe(1);
      // SAFETY: the CLI emits one JSON envelope with these fields.
      const envelope = parseJson<{
        readonly ok: boolean;
        readonly code?: string;
        readonly error?: string;
      }>(jsonResult.stdout);
      expect(envelope.ok).toBe(false);
      expect(envelope.code).toBe("report_tables_missing");
      expect(envelope.error).toContain("System One tables not initialized in this database");
      expect(envelope.error).toContain("Check SQLITE_DB_PATH or run prism dev/doctor to migrate");
      expect(jsonResult.stdout + jsonResult.stderr).not.toContain("no such table");

      const humanResult = runCli(env, ["systemone", "report", "--db", dbPath]);
      expect(humanResult.exitCode).toBe(1);
      expect(humanResult.stderr).toContain("System One tables not initialized in this database");
      expect(humanResult.stderr).not.toContain("no such table");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Guard against accidental return of the full-question baseline.
it("SYSTEMONE_POOL_QUESTION_IDS still exposes the full 12-question contract", () => {
  expect(SYSTEMONE_POOL_QUESTION_IDS).toHaveLength(12);
});
