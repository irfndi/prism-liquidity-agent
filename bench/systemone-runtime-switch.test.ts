// oxlint-disable anti-slop/no-shape-in-symbol-names -- contract fixes deposit_shape_clear.
// oxlint-disable anti-slop/no-known-value-widening -- test fixture JSON answer maps.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase } from "../engine/db.js";
import { DbLive } from "../engine/db-service.js";
import { DbService, type JsonValue } from "../engine/services.js";
import {
  drainSystemOneLocalSkipPersistEntries,
  hydrateSystemOneBudgetFromRecords,
  isSystemOneBreakerOpen,
  parseSystemOneLocalSkips,
  recordSystemOneFailure,
  recordSystemOneLocalSkip,
  resetSystemOneBudgetForTest,
  resetSystemOneGateForTest,
  resetSystemOneVerdictCacheForTest,
  restoreSystemOneBreakerState,
  restoreSystemOneLocalSkips,
  serializeSystemOneBreakerState,
  systemOneBreakerState,
  systemOneGateStats,
  systemOneLocalSkipsMetadataKey,
  systemOneLocalSkipsToday,
  systemOneProviderModelKey,
  systemOneStoreVerdicts,
  systemOneUtcDay,
  type SystemOneBudgetRecord,
} from "../engine/systemone-gate.js";
import {
  hydrateSystemOneIfEnabled,
  systemOneBreakerStateKeyForConfig,
  systemOneGateNeedsHydration,
  type SystemOneGateHydration,
} from "../engine/cycle/systemone-runtime.js";
import { SYSTEMONE_DISABLED, type SystemOnePoolState } from "../engine/systemone-contract.js";
import {
  consultSystemOneBatch,
  consultSystemOneJudgments,
  type SystemOneConfigLike,
} from "../engine/systemone-service.js";
import { summarizeSystemOneRateLimit } from "../engine/systemone-rate-limit.js";
import { isolateSystemOneEnv } from "./helpers.js";

type JsonMap = { [key: string]: JsonValue };

function noul(n: number): JsonValue {
  return { type: "noul", noul: n };
}

function baseAnswers(prefix = ""): JsonMap {
  return {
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
}

function makePool(poolAddress: string): SystemOnePoolState {
  return {
    poolAddress,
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
  };
}

const CLOUDFLARE_CONFIG: SystemOneConfigLike = {
  systemOneEnabled: true,
  systemOneProvider: "cloudflare-workers-ai",
  systemOneModel: "clef-2",
  cloudflareAccountId: "acct",
  cloudflareApiToken: "cf-token",
};

const OPENCODE_CONFIG: SystemOneConfigLike = {
  systemOneEnabled: true,
  systemOneProvider: "opencode-go",
  systemOneModel: "gemini-decision-2",
  opencodeApiKey: "oc-key",
};

const CLEF_KEY = systemOneProviderModelKey("cloudflare-workers-ai", "clef-2");
const GEMINI_KEY = systemOneProviderModelKey("opencode-go", "gemini-decision-2");

function okResponse(answers: JsonMap, extra: JsonMap = {}): Response {
  return new Response(JSON.stringify({ answers, ...extra }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

let restoreEnv: (() => void) | undefined;

beforeEach(() => {
  restoreEnv = isolateSystemOneEnv();
  resetSystemOneGateForTest();
  resetSystemOneVerdictCacheForTest();
  resetSystemOneBudgetForTest();
});

afterEach(() => {
  restoreEnv?.();
  restoreEnv = undefined;
  resetSystemOneGateForTest();
  resetSystemOneVerdictCacheForTest();
  resetSystemOneBudgetForTest();
});

describe("provider:model gate isolation", () => {
  it("an open Clef breaker cannot block Gemini after a hot switch (and vice versa)", () => {
    recordSystemOneFailure("rate_limited", CLEF_KEY);
    const now = Date.now();
    expect(isSystemOneBreakerOpen(now, CLEF_KEY)).toBe(true);
    expect(isSystemOneBreakerOpen(now, GEMINI_KEY)).toBe(false);
    expect(systemOneBreakerState(CLEF_KEY).failures).toBe(1);
    expect(systemOneBreakerState(GEMINI_KEY)).toEqual({ cooldownUntil: 0, failures: 0 });
  });

  it("persisted breaker state restores only into its own bucket", () => {
    const now = Date.now();
    restoreSystemOneBreakerState({ cooldownUntil: now + 60_000, failures: 3 }, now, CLEF_KEY);
    expect(isSystemOneBreakerOpen(now, CLEF_KEY)).toBe(true);
    expect(isSystemOneBreakerOpen(now, GEMINI_KEY)).toBe(false);
    const clefRaw = serializeSystemOneBreakerState(CLEF_KEY);
    const geminiRaw = serializeSystemOneBreakerState(GEMINI_KEY);
    expect(JSON.parse(clefRaw)).toMatchObject({ failures: 3 });
    expect(JSON.parse(geminiRaw)).toMatchObject({ failures: 0, cooldownUntil: 0 });
  });

  it("hourly call caps are per provider:model while daily spend stays shared", async () => {
    const now = Date.now();
    hydrateSystemOneBudgetFromRecords(
      [
        {
          timestamp: now,
          fromCache: false,
          providerAttempted: true,
          estimatedCostUsd: 0.002,
          provider: "cloudflare-workers-ai",
          model: "clef-2",
          requestId: "req-clef",
        },
      ],
      now,
      CLEF_KEY,
    );
    expect(systemOneGateStats(now, CLEF_KEY).callsThisHour).toBe(1);
    expect(systemOneGateStats(now, GEMINI_KEY).callsThisHour).toBe(0);
    // Shared daily spend survived the switch.
    expect(systemOneGateStats(now, GEMINI_KEY).spendTodayUsd).toBeCloseTo(0.002, 9);
  });

  it("a null-cost OpenCode reservation does not suppress its verdict spend shares", () => {
    const now = Date.now();
    const records: SystemOneBudgetRecord[] = [
      {
        timestamp: now,
        budgetReservedAtMs: now,
        requestId: "req-go",
        fromCache: false,
        providerAttempted: true,
        estimatedCostUsd: null,
        budgetReservation: true,
      },
      {
        timestamp: now,
        budgetReservedAtMs: now,
        requestId: "req-go",
        fromCache: false,
        providerAttempted: true,
        estimatedCostUsd: 0.002,
        provider: "opencode-go",
        model: "gemini-decision-2",
      },
      {
        timestamp: now,
        budgetReservedAtMs: now,
        requestId: "req-go",
        fromCache: false,
        providerAttempted: true,
        estimatedCostUsd: 0.002,
        provider: "opencode-go",
        model: "gemini-decision-2",
      },
    ];
    hydrateSystemOneBudgetFromRecords(records, now, GEMINI_KEY);
    expect(systemOneGateStats(now, GEMINI_KEY).spendTodayUsd).toBeCloseTo(0.004, 9);
    expect(systemOneGateStats(now, GEMINI_KEY).callsThisHour).toBe(1);
  });
});

describe("local-skip accounting", () => {
  it("counts refusals per provider:model/day and drains persistable entries", () => {
    const now = Date.now();
    recordSystemOneLocalSkip(CLEF_KEY, "rate_limited", now);
    recordSystemOneLocalSkip(CLEF_KEY, "budget", now);
    recordSystemOneLocalSkip(GEMINI_KEY, "rate_limited", now);
    expect(systemOneLocalSkipsToday(CLEF_KEY, now)).toEqual({
      total: 2,
      byReason: { rate_limited: 1, budget: 1 },
    });
    expect(systemOneLocalSkipsToday(GEMINI_KEY, now).total).toBe(1);

    const entries = drainSystemOneLocalSkipPersistEntries();
    const day = systemOneUtcDay(now);
    const clefEntry = entries.find(
      (entry) => entry.key === systemOneLocalSkipsMetadataKey(CLEF_KEY, day),
    );
    expect(parseSystemOneLocalSkips(clefEntry?.value ?? null)).toEqual({
      total: 2,
      byReason: { rate_limited: 1, budget: 1 },
    });
    // Drain is destructive: a second drain has nothing new to persist.
    expect(drainSystemOneLocalSkipPersistEntries()).toHaveLength(0);
  });

  it("restores persisted counts without double-counting newer memory", () => {
    const now = Date.now();
    const day = systemOneUtcDay(now);
    recordSystemOneLocalSkip(CLEF_KEY, "limit", now);
    restoreSystemOneLocalSkips(CLEF_KEY, day, { total: 5, byReason: { limit: 3, budget: 2 } }, now);
    expect(systemOneLocalSkipsToday(CLEF_KEY, now)).toEqual({
      total: 5,
      byReason: { limit: 3, budget: 2 },
    });
    // A stale day never seeds today's counters.
    restoreSystemOneLocalSkips(CLEF_KEY, "1999-01-01", { total: 9, byReason: { limit: 9 } }, now);
    expect(systemOneLocalSkipsToday(CLEF_KEY, now).total).toBe(5);
  });
});

describe("OpenCode Go usage accounting", () => {
  it("charges usage.list_cost (not a fictitious Gemini list price) and reconciles spend", async () => {
    const out = await consultSystemOneJudgments(
      makePool("PoolGoUsage1111111111111111111111111"),
      {
        ...OPENCODE_CONFIG,
        systemOneDailyBudgetUsd: 5,
      },
      {
        fetchImpl: async () =>
          okResponse(baseAnswers(), {
            usage: { opencode: { billing_source: "go-plan", cost: 0, list_cost: 0.004 } },
          }),
      },
    );
    expect(out.ok).toBe(true);
    expect(out.estimatedCostUsd).toBeCloseTo(0.004, 9);
    expect(systemOneGateStats(Date.now(), GEMINI_KEY).spendTodayUsd).toBeCloseTo(0.004, 9);
  });

  it("does not block an unpriced OpenCode Go model as an unpriced remote", async () => {
    const out = await consultSystemOneJudgments(
      makePool("PoolGoFree111111111111111111111111"),
      {
        ...OPENCODE_CONFIG,
        // Positive cap + null estimate: a priced remote would fail closed here.
        systemOneDailyBudgetUsd: 0.001,
      },
      { fetchImpl: async () => okResponse(baseAnswers()) },
    );
    expect(out.ok).toBe(true);
  });
});

describe("batch per-pool isolation + breaker", () => {
  it("one malformed pool answer keeps valid siblings and does not trip the breaker", async () => {
    const now = Date.now();
    const out = await consultSystemOneBatch(
      [
        makePool("PoolIsoA111111111111111111111111111111"),
        makePool("PoolIsoB111111111111111111111111111111"),
      ],
      CLOUDFLARE_CONFIG,
      { fetchImpl: async () => okResponse(baseAnswers("p0__")) },
    );
    expect(out.results[0]?.ok).toBe(true);
    expect(out.results[1]?.failure).toBe("invalid");
    expect(isSystemOneBreakerOpen(now, CLEF_KEY)).toBe(false);
  });

  it("an all-invalid batch still trips the breaker", async () => {
    const now = Date.now();
    const out = await consultSystemOneBatch(
      [
        makePool("PoolIsoC111111111111111111111111111111"),
        makePool("PoolIsoD111111111111111111111111111111"),
      ],
      CLOUDFLARE_CONFIG,
      { fetchImpl: async () => okResponse({}) },
    );
    expect(out.results.every((result) => result.failure === "invalid")).toBe(true);
    expect(isSystemOneBreakerOpen(now, CLEF_KEY)).toBe(true);
  });
});

describe("transport retry + 429 diagnostics", () => {
  it("retries one transient 5xx and succeeds without tripping the breaker", async () => {
    let calls = 0;
    const out = await consultSystemOneJudgments(
      makePool("PoolRetry1111111111111111111111111"),
      CLOUDFLARE_CONFIG,
      {
        fetchImpl: async () => {
          calls += 1;
          return calls === 1 ? new Response("boom", { status: 500 }) : okResponse(baseAnswers());
        },
      },
    );
    expect(calls).toBe(2);
    expect(out.ok).toBe(true);
    expect(isSystemOneBreakerOpen(Date.now(), CLEF_KEY)).toBe(false);
  });

  it("never retries a 429 and classifies the diagnostic without leaking the body", async () => {
    let calls = 0;
    const out = await consultSystemOneJudgments(
      makePool("Pool4291111111111111111111111111111"),
      CLOUDFLARE_CONFIG,
      {
        fetchImpl: async () => {
          calls += 1;
          return new Response(
            JSON.stringify({ error: { code: "quota_exceeded", message: "key=sk-secret-value" } }),
            { status: 429, headers: { "retry-after": "2" } },
          );
        },
      },
    );
    expect(calls).toBe(1);
    expect(out.failure).toBe("rate_limited");
    const diagnostic = summarizeSystemOneRateLimit(
      429,
      "120",
      JSON.stringify({ error: { code: "quota_exceeded", message: "key=sk-secret-value" } }),
    );
    expect(diagnostic).toEqual({
      status: 429,
      retryAfterMs: 5_000,
      bodyClass: "json:quota_exceeded",
    });
    expect(JSON.stringify(diagnostic)).not.toContain("sk-secret-value");
    expect(summarizeSystemOneRateLimit(429, null, "slow down").bodyClass).toBe("text:small");
    expect(summarizeSystemOneRateLimit(429, null, "").bodyClass).toBe("empty");
  });
});

describe("shared verdict cache", () => {
  it("batch-stores with one file write, per-prefix caps and a writer tag", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-systemone-switch-cache-"));
    const path = join(dir, "shared.json");
    try {
      const now = Date.now();
      const ok = { ...SYSTEMONE_DISABLED, ok: true, failure: null };
      const clefEntries = Array.from({ length: 300 }, (_, index) => ({
        key: `cloudflare-workers-ai:clef-2:v1:pool${index}:state`,
        judgments: ok,
        nowMs: now + index,
      }));
      const geminiEntries = Array.from({ length: 5 }, (_, index) => ({
        key: `opencode-go:gemini-decision-2:v1:pool${index}:state`,
        judgments: ok,
        nowMs: now + 1_000 + index,
      }));
      systemOneStoreVerdicts(clefEntries, path);
      systemOneStoreVerdicts(geminiEntries, path);
      interface SharedCacheFileForTest {
        readonly writerId?: string | undefined;
        readonly entries: { readonly [key: string]: { readonly at: number } };
      }
      // SAFETY: the file was just written by systemOneStoreVerdicts above; only writerId/keys are read.
      const file = JSON.parse(readFileSync(path, "utf8")) as SharedCacheFileForTest;
      expect(file.writerId).toMatch(/^\d+:[0-9a-f]+$/);
      const keys = Object.keys(file.entries);
      // The chatty old provider is capped at 256; Gemini entries survive.
      expect(keys.filter((key) => key.startsWith("cloudflare-workers-ai:"))).toHaveLength(256);
      expect(keys.filter((key) => key.startsWith("opencode-go:"))).toHaveLength(5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("hot-switch hydration", () => {
  it("re-hydrates breaker + local skips for the new provider/model key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-systemone-switch-hydrate-"));
    const dbPath = join(dir, "prism.db");
    createDatabase(dbPath).close();
    try {
      const now = Date.now();
      const clefBreakerKey = systemOneBreakerStateKeyForConfig(CLOUDFLARE_CONFIG);
      const geminiBreakerKey = systemOneBreakerStateKeyForConfig(OPENCODE_CONFIG);
      const effect = Effect.gen(function* () {
        const db = yield* DbService;
        if (db.setMetadata === undefined || db.getMetadata === undefined) {
          throw new Error("missing db methods");
        }
        yield* db.setMetadata(clefBreakerKey, JSON.stringify({ cooldownUntil: 0, failures: 0 }));
        yield* db.setMetadata(
          geminiBreakerKey,
          JSON.stringify({ cooldownUntil: now + 60_000, failures: 4 }),
        );
        yield* db.setMetadata(
          systemOneLocalSkipsMetadataKey(GEMINI_KEY, systemOneUtcDay(now)),
          JSON.stringify({ total: 7, byReason: { rate_limited: 7 } }),
        );
        const state: SystemOneGateHydration = {
          budgetHydrated: false,
          breakerRestored: false,
          verdictCacheHydrated: false,
        };
        yield* hydrateSystemOneIfEnabled(db, state, true, 45 * 60_000, clefBreakerKey);
        const afterClef = {
          clefOpen: isSystemOneBreakerOpen(now, CLEF_KEY),
          geminiOpen: isSystemOneBreakerOpen(now, GEMINI_KEY),
          needsGemini: systemOneGateNeedsHydration(state, geminiBreakerKey),
        };
        yield* hydrateSystemOneIfEnabled(db, state, true, 45 * 60_000, geminiBreakerKey);
        return {
          afterClef,
          geminiOpen: isSystemOneBreakerOpen(now, GEMINI_KEY),
          clefOpen: isSystemOneBreakerOpen(now, CLEF_KEY),
          geminiSkips: systemOneLocalSkipsToday(GEMINI_KEY, now),
          state,
        };
      });
      const result = await Effect.runPromise(effect.pipe(Effect.provide(DbLive(dbPath))));
      expect(result.afterClef).toEqual({ clefOpen: false, geminiOpen: false, needsGemini: true });
      expect(result.geminiOpen).toBe(true);
      expect(result.clefOpen).toBe(false);
      expect(result.geminiSkips).toEqual({ total: 7, byReason: { rate_limited: 7 } });
      expect(result.state.hydratedBreakerKey).toBe(geminiBreakerKey);
      expect(systemOneGateNeedsHydration(result.state, geminiBreakerKey)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
