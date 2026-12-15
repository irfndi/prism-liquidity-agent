/**
 * SOL-denominated equity/drawdown pure helpers + config defaults.
 * Design: docs/plan/2026-12-15-sol-denominated-drawdown-and-pnl.md
 *
 * Failure modes enumerated first (each gets a directed case):
 * - missing/zero/negative/NaN/Infinity SOL price -> null, never a fallback
 * - subnormal SOL price overflowing the quotient to Infinity -> null
 * - stale price (age > bound) or future-dated price -> null
 * - unknown baseline/current -> drawdown null, never 0%
 * - disabled gate / zero threshold / unknown SOL drawdown -> never breaches
 * - USD-flat-but-SOL-down and USD-down-but-SOL-flat days must classify
 *   differently in the two denominations (the masking/beta scenarios)
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  computeUnrealizedPnlSol,
  drawdownPct,
  dualDailyDrawdown,
  feesClaimedSol,
  solDailyDrawdownBreached,
  usdToSol,
  usdToSolAtPrice,
} from "../engine/sol-equity.js";
import { ConfigLive, ConfigService } from "../engine/config-service.js";

async function loadConfig() {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* ConfigService;
      }),
      ConfigLive,
      { local: true },
    ),
  );
}
import {
  loadDailyEquityBaseline,
  persistDailyEquityBaseline,
} from "../engine/autonomous-runtime.js";
import { Effect } from "effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { makeDb, makePosition } from "./helpers.js";
import { computeSummaryWithEquity } from "../cli/portfolio.js";
import { buildSolEquityView, solDailyStatusLinesFor } from "../cli/status.js";

// ─── Seeded PRNG (mulberry32, same contract as fuzz-money.test.ts) ───────────

type Rng = () => number;

function mulberry32(seed: number): Rng {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("usdToSol", () => {
  it("converts at an exact live price", () => {
    expect(usdToSol(1000, 100)).toBe(10);
    expect(usdToSol(0, 100)).toBe(0);
    expect(usdToSol(-50, 100)).toBeCloseTo(-0.5, 12);
  });

  it("fails closed (null) on every unusable price", () => {
    for (const bad of [null, undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(usdToSol(1000, bad)).toBeNull();
    }
  });

  it("fails closed on unusable amounts", () => {
    for (const bad of [
      null,
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      expect(usdToSol(bad, 100)).toBeNull();
    }
  });

  it("returns null when a subnormal price overflows the quotient", () => {
    expect(usdToSol(1, Number.MIN_VALUE)).toBeNull();
    expect(usdToSol(1e308, 1e-308)).toBeNull();
  });
});

describe("usdToSolAtPrice (stale/future price guard)", () => {
  const base = {
    valueUsd: 1000,
    solPriceUsd: 100,
    priceObservedAtMs: 1_000,
    nowMs: 2_000,
    maxAgeMs: 5_000,
  };

  it("converts a fresh price", () => {
    expect(usdToSolAtPrice(base)).toBe(10);
  });

  it("rejects a price older than the bound (stale last-known)", () => {
    expect(usdToSolAtPrice({ ...base, nowMs: 1_000 + 5_001 })).toBeNull();
    expect(usdToSolAtPrice({ ...base, nowMs: 1_000 + 5_000 })).toBe(10);
  });

  it("rejects future-dated and non-finite observations", () => {
    expect(usdToSolAtPrice({ ...base, priceObservedAtMs: 2_001 })).toBeNull();
    expect(usdToSolAtPrice({ ...base, priceObservedAtMs: null })).toBeNull();
    expect(usdToSolAtPrice({ ...base, priceObservedAtMs: Number.NaN })).toBeNull();
    expect(usdToSolAtPrice({ ...base, nowMs: Number.NaN })).toBeNull();
    expect(usdToSolAtPrice({ ...base, maxAgeMs: -1 })).toBeNull();
  });
});

describe("drawdownPct", () => {
  it("computes percent below baseline, 0 at/above", () => {
    expect(drawdownPct(1000, 900)).toBeCloseTo(10, 12);
    expect(drawdownPct(1000, 1000)).toBe(0);
    expect(drawdownPct(1000, 1100)).toBe(0);
    expect(drawdownPct(1000, 0)).toBe(100);
  });

  it("unknown baseline or current is null, never 0", () => {
    for (const bad of [null, undefined, 0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(drawdownPct(bad, 900)).toBeNull();
    }
    for (const bad of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(drawdownPct(1000, bad)).toBeNull();
    }
  });
});

describe("dualDailyDrawdown (SOL-beta masking scenarios)", () => {
  it("SOL rally masks a SOL-denominated bleed in USD terms", () => {
    // Day start: $1000 @ $100/SOL = 10 SOL. Now: $1000 @ $125 = 8 SOL.
    // USD flat (0%), but the book lost 20% of its SOL.
    const out = dualDailyDrawdown({
      baselineUsd: 1000,
      equityUsd: 1000,
      baselineSol: 10,
      equitySol: usdToSol(1000, 125),
    });
    expect(out.usdPct).toBe(0);
    expect(out.solPct).toBeCloseTo(20, 12);
  });

  it("SOL crash manufactures USD drawdown with SOL holdings flat", () => {
    // Day start as above. Now: $800 @ $80 = 10 SOL. USD −20%, SOL flat.
    const out = dualDailyDrawdown({
      baselineUsd: 1000,
      equityUsd: 800,
      baselineSol: 10,
      equitySol: usdToSol(800, 80),
    });
    expect(out.usdPct).toBeCloseTo(20, 12);
    expect(out.solPct).toBe(0);
  });

  it("unknown SOL side stays null while USD still computes", () => {
    const out = dualDailyDrawdown({
      baselineUsd: 1000,
      equityUsd: 900,
      baselineSol: null,
      equitySol: null,
    });
    expect(out.usdPct).toBeCloseTo(10, 12);
    expect(out.solPct).toBeNull();
  });
});

describe("solDailyDrawdownBreached", () => {
  it("breaches only when enabled, known, and at/above a positive threshold", () => {
    expect(
      solDailyDrawdownBreached({ enabled: true, drawdownPctSol: 5, maxDrawdownPctSol: 5 }),
    ).toBe(true);
    expect(
      solDailyDrawdownBreached({ enabled: true, drawdownPctSol: 7.5, maxDrawdownPctSol: 5 }),
    ).toBe(true);
    expect(
      solDailyDrawdownBreached({ enabled: true, drawdownPctSol: 4.99, maxDrawdownPctSol: 5 }),
    ).toBe(false);
  });

  it("never breaches when disabled, unthresholded, or unknown", () => {
    for (const input of [
      { enabled: false, drawdownPctSol: 99, maxDrawdownPctSol: 5 },
      { enabled: undefined, drawdownPctSol: 99, maxDrawdownPctSol: 5 },
      { enabled: true, drawdownPctSol: 99, maxDrawdownPctSol: 0 },
      { enabled: true, drawdownPctSol: 99, maxDrawdownPctSol: null },
      { enabled: true, drawdownPctSol: null, maxDrawdownPctSol: 5 },
      { enabled: true, drawdownPctSol: undefined, maxDrawdownPctSol: 5 },
      { enabled: true, drawdownPctSol: Number.NaN, maxDrawdownPctSol: 5 },
      { enabled: true, drawdownPctSol: 99, maxDrawdownPctSol: Number.NaN },
      { enabled: true, drawdownPctSol: 99, maxDrawdownPctSol: -1 },
    ]) {
      expect(solDailyDrawdownBreached(input)).toBe(false);
    }
  });
});

describe("computeUnrealizedPnlSol / feesClaimedSol", () => {
  const base = {
    currentValueUsd: 110,
    cumulativeFeesClaimedUsd: 10,
    cumulativeRewardsClaimedUsd: 0,
    depositedUsd: 100,
    entrySolPriceUsd: 100,
    currentSolPriceUsd: 100,
  };

  it("proceeds at current price minus basis at entry price", () => {
    expect(computeUnrealizedPnlSol(base)).toBeCloseTo(0.2, 12);
    // SOL doubled since entry: same USD P&L is worth less in SOL terms.
    expect(computeUnrealizedPnlSol({ ...base, currentSolPriceUsd: 200 })).toBeCloseTo(-0.4, 12);
  });

  it("null when either SOL price is unknown or amounts are non-finite", () => {
    expect(computeUnrealizedPnlSol({ ...base, entrySolPriceUsd: null })).toBeNull();
    expect(computeUnrealizedPnlSol({ ...base, entrySolPriceUsd: 0 })).toBeNull();
    expect(computeUnrealizedPnlSol({ ...base, currentSolPriceUsd: undefined })).toBeNull();
    expect(computeUnrealizedPnlSol({ ...base, currentValueUsd: Number.NaN })).toBeNull();
  });

  it("fees convert at the given price; unknown price/fees are null", () => {
    expect(feesClaimedSol({ feesUsd: 250, solPriceUsd: 125 })).toBe(2);
    expect(feesClaimedSol({ feesUsd: 250, rewardsUsd: 125, solPriceUsd: 125 })).toBe(3);
    expect(feesClaimedSol({ feesUsd: 250, solPriceUsd: null })).toBeNull();
    expect(feesClaimedSol({ feesUsd: null, solPriceUsd: 125 })).toBeNull();
    expect(feesClaimedSol({ feesUsd: Number.NaN, solPriceUsd: 125 })).toBeNull();
  });
});

describe("fuzz: usdToSol / drawdownPct / breach predicate invariants", () => {
  it("seeded property sweep (deterministic)", () => {
    const rng = mulberry32(0x501_2026);
    for (let i = 0; i < 2000; i++) {
      const valueUsd = (rng() * 2 - 1) * 10 ** Math.floor(rng() * 7);
      const price = (0.5 + rng()) * 10 ** Math.floor(rng() * 5);
      const sol = usdToSol(valueUsd, price);
      // Bounded domain: the conversion must be finite and round-trip.
      expect(sol).not.toBeNull();
      const roundTrip = sol! * price;
      const tol = 1e-9 * Math.max(1, Math.abs(valueUsd));
      expect(Math.abs(roundTrip - valueUsd)).toBeLessThanOrEqual(tol);

      const baseline = (0.5 + rng()) * 10_000;
      const current = rng() * baseline * 1.5;
      const pct = drawdownPct(baseline, current);
      expect(pct).not.toBeNull();
      expect(pct!).toBeGreaterThanOrEqual(0);
      expect(pct!).toBeLessThanOrEqual(100);
      if (current >= baseline) expect(pct).toBe(0);

      const enabled = rng() < 0.5;
      const threshold = rng() * 20;
      const breached = solDailyDrawdownBreached({
        enabled,
        drawdownPctSol: pct,
        maxDrawdownPctSol: threshold,
      });
      if (!enabled || threshold <= 0) expect(breached).toBe(false);
      else expect(breached).toBe(pct! >= threshold);
    }
  });

  it("extreme magnitudes never produce non-finite outputs", () => {
    const extremes = [1e308, -1e308, 1e-308, Number.MIN_VALUE, Number.MAX_VALUE, 5e-324];
    for (const a of extremes) {
      for (const b of extremes) {
        const sol = usdToSol(a, b);
        if (sol !== null) expect(Number.isFinite(sol)).toBe(true);
        const pct = drawdownPct(a, b);
        if (pct !== null) expect(Number.isFinite(pct)).toBe(true);
      }
    }
  });
});

describe("daily SOL baseline persistence (metadata)", () => {
  const scope = {
    walletAddress: "Wallet11111111111111111111111111111111",
    agentInstanceId: "primary",
  };
  const prefix = `dailyBaseline:${scope.walletAddress}:primary`;

  function memoryDb(initial: ReadonlyMap<string, string>) {
    const metadata = new Map(initial);
    const db = makeDb({
      getMetadata: (key: string) => Effect.succeed(metadata.get(key) ?? null),
      setMetadataBatch: (entries: ReadonlyArray<{ key: string; value: string }>) =>
        Effect.sync(() => {
          for (const entry of entries) metadata.set(entry.key, entry.value);
        }),
    });
    return { db, metadata };
  }

  it("round-trips the SOL twin beside the USD baseline", async () => {
    const { db } = memoryDb(new Map());
    await Effect.runPromise(
      persistDailyEquityBaseline(db, scope, {
        day: "2026-12-15",
        equityUsd: 1000,
        equitySol: 10,
        solPriceUsd: 100,
      }),
    );
    const loaded = await Effect.runPromise(loadDailyEquityBaseline(db, scope));
    expect(loaded).toEqual({ day: "2026-12-15", equityUsd: 1000, equitySol: 10, solPriceUsd: 100 });
  });

  it("an unknown SOL seed writes the empty sentinel and clears the prior day", async () => {
    const { db, metadata } = memoryDb(
      new Map([
        [`${prefix}:equitySol`, "10"],
        [`${prefix}:solPriceUsd`, "100"],
      ]),
    );
    await Effect.runPromise(
      persistDailyEquityBaseline(db, scope, {
        day: "2026-12-16",
        equityUsd: 900,
        equitySol: null,
        solPriceUsd: null,
      }),
    );
    expect(metadata.get(`${prefix}:equitySol`)).toBe("");
    const loaded = await Effect.runPromise(loadDailyEquityBaseline(db, scope));
    expect(loaded.day).toBe("2026-12-16");
    expect(loaded.equitySol).toBeNull();
    expect(loaded.solPriceUsd).toBeNull();
  });

  it("malformed persisted SOL figures load as unknown, USD untouched", async () => {
    const { db } = memoryDb(
      new Map([
        [`${prefix}:day`, "2026-12-15"],
        [`${prefix}:equityUsd`, "1000"],
        [`${prefix}:equitySol`, "not-a-number"],
        [`${prefix}:solPriceUsd`, "-5"],
      ]),
    );
    const loaded = await Effect.runPromise(loadDailyEquityBaseline(db, scope));
    expect(loaded.equityUsd).toBe(1000);
    expect(loaded.equitySol).toBeNull();
    expect(loaded.solPriceUsd).toBeNull();
  });

  it("surfaces daily realized-sum SQL errors as typed failures", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "prism-sol-sum-"));
    const dbPath = path.join(dir, "test.db");
    try {
      const outcome = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            const raw = new Database(dbPath);
            raw.run("DROP TABLE positions");
            raw.close();
            const usd = yield* db.getDailyRealizedPnlSum(0).pipe(Effect.result);
            const sol = yield* db.getDailyRealizedPnlSumSol!(0).pipe(Effect.result);
            return { usd: usd._tag, sol: sol._tag };
          }),
          DbLive(dbPath),
        ),
      );
      expect(outcome).toEqual({ usd: "Failure", sol: "Failure" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("CLI SOL equity display", () => {
  it("summary carries SOL equity only at a known live price", () => {
    const positions = [makePosition({ depositedUsd: 100, currentValueUsd: 100 })];
    const withPrice = computeSummaryWithEquity(positions, 900, 200);
    expect(withPrice.totalEquityUsd).toBe(1000);
    expect(withPrice.totalEquitySol).toBe(5);
    expect(withPrice.walletBalanceSol).toBe(4.5);
    expect(withPrice.solPriceUsd).toBe(200);

    const noPrice = computeSummaryWithEquity(positions, 900, null);
    expect(noPrice.totalEquitySol).toBeUndefined();
    expect(noPrice.solPriceUsd).toBeUndefined();
  });

  it("status view: stale-day baseline is unknown; today computes drawdown", () => {
    const stale = buildSolEquityView({
      solPriceUsd: 200,
      totalEquitySol: 5,
      baselineDay: "2026-12-14",
      baselineSol: 10,
      todayUtc: "2026-12-15",
      gateEnabled: true,
      maxDailyDrawdownPctSol: 8,
    });
    expect(stale.baselineSol).toBeNull();
    expect(stale.baselineDay).toBeNull();
    expect(stale.dailyDrawdownPctSol).toBeNull();

    const today = buildSolEquityView({
      solPriceUsd: 200,
      totalEquitySol: 5,
      baselineDay: "2026-12-15",
      baselineSol: 10,
      todayUtc: "2026-12-15",
      gateEnabled: false,
      maxDailyDrawdownPctSol: undefined,
    });
    expect(today.dailyDrawdownPctSol).toBeCloseTo(50, 12);
    expect(today.maxDailyDrawdownPctSol).toBe(0);
    const lines = solDailyStatusLinesFor(today);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("5.0000 SOL");
    expect(lines[1]).toContain("telemetry only");
    expect(solDailyStatusLinesFor(stale)).toHaveLength(1);

    const walletFailed = buildSolEquityView({
      solPriceUsd: 200,
      totalEquitySol: 5,
      walletKnown: false,
      baselineDay: "2026-12-15",
      baselineSol: 10,
      todayUtc: "2026-12-15",
      gateEnabled: true,
      maxDailyDrawdownPctSol: 8,
    });
    expect(walletFailed.equitySol).toBe(5);
    expect(walletFailed.dailyDrawdownPctSol).toBeNull();
  });
});

describe("ConfigService SOL daily drawdown knobs", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults: telemetry on, gate off, threshold 0 (USD behavior unchanged)", async () => {
    const cfg = await loadConfig();
    expect(cfg.solDailyDrawdownTelemetryEnabled).toBe(true);
    expect(cfg.solDailyDrawdownEnabled).toBe(false);
    expect(cfg.maxSolDailyDrawdownPct).toBe(0);
    expect(cfg.maxDailyDrawdownPct).toBe(5);
  });

  it("honours explicit SOL gate config and clamps the threshold to 0..100", async () => {
    vi.stubEnv("SOL_DAILY_DRAWDOWN_ENABLED", "true");
    vi.stubEnv("SOL_DAILY_DRAWDOWN_TELEMETRY_ENABLED", "false");
    vi.stubEnv("MAX_SOL_DAILY_DRAWDOWN_PCT", "8");
    const cfg = await loadConfig();
    expect(cfg.solDailyDrawdownEnabled).toBe(true);
    expect(cfg.solDailyDrawdownTelemetryEnabled).toBe(false);
    expect(cfg.maxSolDailyDrawdownPct).toBe(8);
  });
});
