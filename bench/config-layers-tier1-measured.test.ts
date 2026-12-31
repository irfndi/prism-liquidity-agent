/**
 * Issue #888 Tier 1 measured derivations (`docs/config-layers.md` §3
 * T1-12..T1-16): pure, bounded, fail-closed formulas over measured receipt /
 * pool evidence with explicit static fallbacks and provenance in
 * `prism config show`.
 */
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearConfigWarnings, reloadConfigSnapshotStrict } from "../engine/config-service.js";
import {
  deriveActiveBandDepthFloorUsd,
  deriveExitImpactMaxPct,
  deriveReceiptSwapCostPct,
  deriveVolatilityScaledTrailingStopPct,
  SOL_RESERVES_RULE,
  TIER1_SWAP_COST_BOUNDS,
} from "../engine/config/derived-policy.js";
import { TIER0_ACTIVE_ENV } from "../engine/config/prism-toml.js";
import { buildShowRows } from "../cli/lib/config-layers.js";

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  clearConfigWarnings();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-tier1-derived-"));
  tempDirs.push(dir);
  return join(dir, "prism-test.db");
}

async function loadStrictConfig(env: Record<string, string | undefined>) {
  return Effect.runPromise(
    reloadConfigSnapshotStrict(env).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnvRecord(env, { preserveEmptyStrings: true }),
      ),
    ),
  );
}

function showBase() {
  return {
    dotEnv: new Map<string, string>(),
    toml: new Map<string, string>(),
    db: new Map<string, string>(),
    preset: new Map<string, string>(),
    presetName: null,
  };
}

describe("T1-12 measured receipt-shortfall swap costs", () => {
  const bounds = TIER1_SWAP_COST_BOUNDS.RUNNER_SWAP_COST_PCT;

  it("falls back to the static constant when fewer than minSamples receipts exist", () => {
    const derived = deriveReceiptSwapCostPct({
      shortfallPctSamples: [0.02, 0.03],
      ...bounds,
    });
    expect(derived.rule).toBe("T1-12");
    expect(derived.binding).toBe("static-fallback");
    expect(derived.value).toBe(bounds.staticFallbackPct);
    expect(derived.sampleCount).toBe(2);
    expect(derived.value).toBeGreaterThan(0);
  });

  it("takes the rolling median of usable samples and ignores invalid rows", () => {
    const derived = deriveReceiptSwapCostPct({
      shortfallPctSamples: [0.004, 0.008, 0.02, 0, Number.NaN, 1.5],
      ...bounds,
    });
    expect(derived.binding).toBe("derived");
    expect(derived.sampleCount).toBe(3);
    expect(derived.value).toBe(0.008);
  });

  it("clamps a median above the safe maximum", () => {
    const derived = deriveReceiptSwapCostPct({
      shortfallPctSamples: [0.2, 0.3, 0.4],
      ...bounds,
    });
    expect(derived.binding).toBe("derived");
    expect(derived.value).toBe(bounds.maxPct);
  });

  it("derives unset swap costs from settled receipts under Tier 0 only", async () => {
    const dbPath = tempDbPath();
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE positions (position_id TEXT PRIMARY KEY, deposited_usd REAL);
      CREATE TABLE position_events (
        position_id TEXT,
        event TEXT,
        metadata TEXT,
        created_at INTEGER
      );
    `);
    for (let i = 0; i < 3; i++) {
      db.query("INSERT INTO positions (position_id, deposited_usd) VALUES (?, ?)").run(
        `p${i}`,
        100,
      );
      db.query(
        "INSERT INTO position_events (position_id, event, metadata, created_at) VALUES (?, 'EXIT', ?, ?)",
      ).run(
        `p${i}`,
        JSON.stringify({ closeCostSource: "actual", actualSwapCostUsd: 2 }),
        1_000 + i,
      );
    }
    db.close();

    const legacy = await loadStrictConfig({ SQLITE_DB_PATH: dbPath });
    expect(legacy.runnerSwapCostPct).toBe(bounds.staticFallbackPct);

    const tier0 = await loadStrictConfig({
      [TIER0_ACTIVE_ENV]: "1",
      SQLITE_DB_PATH: dbPath,
    });
    expect(tier0.runnerSwapCostPct).toBe(0.02);
    expect(tier0.capitalPrepSlippagePct).toBe(0.02);
    expect(tier0.tier0Active).toBe(true);
  });

  it("lets an explicit swap-cost override beat the derivation", async () => {
    const dbPath = tempDbPath();
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE positions (position_id TEXT PRIMARY KEY, deposited_usd REAL);
      CREATE TABLE position_events (position_id TEXT, event TEXT, metadata TEXT, created_at INTEGER);
    `);
    for (let i = 0; i < 3; i++) {
      db.query("INSERT INTO positions (position_id, deposited_usd) VALUES (?, ?)").run(
        `p${i}`,
        100,
      );
      db.query(
        "INSERT INTO position_events (position_id, event, metadata, created_at) VALUES (?, 'EXIT', ?, ?)",
      ).run(
        `p${i}`,
        JSON.stringify({ closeCostSource: "actual", actualSwapCostUsd: 2 }),
        1_000 + i,
      );
    }
    db.close();
    const cfg = await loadStrictConfig({
      [TIER0_ACTIVE_ENV]: "1",
      SQLITE_DB_PATH: dbPath,
      RUNNER_SWAP_COST_PCT: "0.007",
    });
    expect(cfg.runnerSwapCostPct).toBe(0.007);
  });

  it("shows T1-12 provenance in config show following the receipts", async () => {
    const dbPath = tempDbPath();
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE positions (position_id TEXT PRIMARY KEY, deposited_usd REAL);
      CREATE TABLE position_events (position_id TEXT, event TEXT, metadata TEXT, created_at INTEGER);
    `);
    for (let i = 0; i < 3; i++) {
      db.query("INSERT INTO positions (position_id, deposited_usd) VALUES (?, ?)").run(
        `p${i}`,
        100,
      );
      db.query(
        "INSERT INTO position_events (position_id, event, metadata, created_at) VALUES (?, 'EXIT', ?, ?)",
      ).run(
        `p${i}`,
        JSON.stringify({ closeCostSource: "actual", actualSwapCostUsd: 2 }),
        1_000 + i,
      );
    }
    db.close();
    const rows = await buildShowRows(
      {
        ...showBase(),
        toml: new Map([["SQLITE_DB_PATH", dbPath]]),
        prismToml: new Map([["PAPER_TRADING", "true"]]),
      },
      "RUNNER_SWAP_COST_PCT",
      true,
    );
    expect(rows[0]?.source).toBe("derived");
    expect(rows[0]?.display).toBe("0.02");
    expect(rows[0]?.provenance?.derived).toMatchObject({
      rule: "T1-12",
      fallback: false,
    });
    const legacy = await buildShowRows(showBase(), "RUNNER_SWAP_COST_PCT", true);
    expect(legacy[0]?.provenance?.derived).toBeNull();
  });
});

describe("T1-13 expected-fee-capture EXIT_IMPACT_MAX_PCT", () => {
  it("uses the static fallback when pool fees are unmeasured", () => {
    const derived = deriveExitImpactMaxPct({
      expectedRemainingHoldFeeCapturePct: null,
      staticFallbackPct: 0.05,
    });
    expect(derived.rule).toBe("T1-13");
    expect(derived.binding).toBe("static-fallback");
    expect(derived.value).toBe(0.05);
  });

  it("preserves the explicit infinite ceiling (gate disabled) when fees are unmeasured", () => {
    const derived = deriveExitImpactMaxPct({
      expectedRemainingHoldFeeCapturePct: null,
      staticFallbackPct: Number.POSITIVE_INFINITY,
    });
    expect(derived.value).toBe(Number.POSITIVE_INFINITY);
  });

  it("bounds the measured capture to the configured floor and ceiling", () => {
    const mid = deriveExitImpactMaxPct({
      expectedRemainingHoldFeeCapturePct: 0.036,
      staticFallbackPct: 0.05,
    });
    expect(mid.binding).toBe("derived");
    expect(mid.value).toBe(0.036);
    expect(
      deriveExitImpactMaxPct({
        expectedRemainingHoldFeeCapturePct: 0.8,
        staticFallbackPct: 0.05,
      }).value,
    ).toBe(0.1);
    expect(
      deriveExitImpactMaxPct({
        expectedRemainingHoldFeeCapturePct: 0.001,
        staticFallbackPct: 0.05,
      }).value,
    ).toBe(0.01);
  });
});

describe("T1-14 volatility-scaled trailing stop", () => {
  it("keeps an explicit TRAILING_STOP_PCT unchanged", () => {
    const derived = deriveVolatilityScaledTrailingStopPct({
      maxLossPct: 0.15,
      staticFallbackPct: 0.1,
      explicitTrailingStopPct: 0.07,
      volatilityPriceBps: 250,
      referenceVolatilityBps: 500,
    });
    expect(derived.rule).toBe("T1-14");
    expect(derived.binding).toBe("explicit");
    expect(derived.value).toBe(0.07);
  });

  it("falls back to 2/3 x max_loss_pct when pool volatility is unknown", () => {
    const derived = deriveVolatilityScaledTrailingStopPct({
      maxLossPct: 0.15,
      staticFallbackPct: 0.1,
      volatilityPriceBps: null,
      referenceVolatilityBps: 500,
    });
    expect(derived.binding).toBe("static-fallback");
    expect(derived.value).toBe(0.1);
  });

  it("scales with volatility inside [minFloor, max_loss_pct]", () => {
    const low = deriveVolatilityScaledTrailingStopPct({
      maxLossPct: 0.15,
      staticFallbackPct: 0.1,
      volatilityPriceBps: 250,
      referenceVolatilityBps: 500,
    });
    expect(low.binding).toBe("derived");
    expect(low.value).toBe(0.05);
    const floored = deriveVolatilityScaledTrailingStopPct({
      maxLossPct: 0.15,
      staticFallbackPct: 0.1,
      volatilityPriceBps: 1,
      referenceVolatilityBps: 500,
    });
    expect(floored.value).toBe(0.02);
    const capped = deriveVolatilityScaledTrailingStopPct({
      maxLossPct: 0.15,
      staticFallbackPct: 0.1,
      volatilityPriceBps: 50_000,
      referenceVolatilityBps: 500,
    });
    expect(capped.value).toBe(0.15);
  });
});

describe("T1-15 dynamic active-band depth floor", () => {
  it("scales the required depth with the derived ticket size", () => {
    const equity100 = deriveActiveBandDepthFloorUsd({
      ticketSizeUsd: 5,
      depthShareFraction: 0.15,
    });
    const equity300 = deriveActiveBandDepthFloorUsd({
      ticketSizeUsd: 15,
      depthShareFraction: 0.15,
    });
    const equity1000 = deriveActiveBandDepthFloorUsd({
      ticketSizeUsd: 50,
      depthShareFraction: 0.15,
    });
    expect(equity100.rule).toBe("T1-15");
    expect(equity100.value).toBe(50);
    expect(equity300.value).toBe(100);
    expect(equity1000.value).toBe(333.34);
    expect(equity100.value).toBeLessThan(equity300.value);
    expect(equity300.value).toBeLessThan(equity1000.value);
  });

  it("uses the static floor when the ticket is unknown", () => {
    const derived = deriveActiveBandDepthFloorUsd({
      ticketSizeUsd: null,
      depthShareFraction: 0.15,
    });
    expect(derived.binding).toBe("static-fallback");
    expect(derived.value).toBe(50);
  });
});

describe("T1-16 derived SOL reserves in config show", () => {
  it("reports measured SOL cost samples with T1-16 provenance", async () => {
    const dbPath = tempDbPath();
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE positions (
        position_id TEXT PRIMARY KEY,
        position_pubkey TEXT,
        entry_overhead_usd REAL,
        entry_sol_price_usd REAL,
        timestamp INTEGER
      );
      CREATE TABLE position_events (
        position_id TEXT,
        event TEXT,
        metadata TEXT,
        created_at INTEGER
      );
    `);
    // $20 at $100/SOL = 0.2 SOL = 200,000,000 lamports (above the static floor).
    // Live-only sample: requires a non-null `position_pubkey`.
    db.query(
      "INSERT INTO positions (position_id, position_pubkey, entry_overhead_usd, entry_sol_price_usd, timestamp) VALUES ('p1', 'LivePk1111111111111111111111111111111111111', 20, 100, 1)",
    ).run();
    db.close();
    const rows = await buildShowRows(
      {
        ...showBase(),
        toml: new Map([["SQLITE_DB_PATH", dbPath]]),
        prismToml: new Map([["PAPER_TRADING", "true"]]),
      },
      "SOL_MIN_ENTRY_LAMPORTS",
      true,
    );
    expect(rows[0]?.source).toBe("derived");
    expect(rows[0]?.display).toBe("200000000");
    expect(rows[0]?.provenance?.derived).toMatchObject({
      rule: SOL_RESERVES_RULE,
      fallback: false,
    });
  });

  it("reports a static fallback when no priced sample exists", async () => {
    const dbPath = tempDbPath();
    const rows = await buildShowRows(
      {
        ...showBase(),
        toml: new Map([["SQLITE_DB_PATH", dbPath]]),
        prismToml: new Map([["PAPER_TRADING", "true"]]),
      },
      "SOL_GAS_RESERVE_LAMPORTS",
      true,
    );
    expect(rows[0]?.source).toBe("derived");
    expect(rows[0]?.display).toBe("20000000");
    expect(rows[0]?.provenance?.derived).toMatchObject({
      rule: SOL_RESERVES_RULE,
      fallback: true,
    });
  });
});
