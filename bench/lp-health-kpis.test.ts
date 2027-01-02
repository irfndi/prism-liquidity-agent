/**
 * Measurement-only LP health KPIs (`feeRetentionRatio` + `roundtripRate`).
 *
 * Failure modes enumerated before the code:
 * - a cohort with no gross fees must report a null retention ratio, never a
 *   divide-by-zero Infinity/NaN or a fabricated 0;
 * - unpriced closes must be counted and disclosed, never assumed to be 0 PnL;
 * - a round-trip must require BOTH positive fee/reward income and a net loss —
 *   a plain fee-less loss is not a give-back round trip;
 * - forensics and report must agree on the same closed-cohort formula, and the
 *   report envelope must still validate with the additive optional fields.
 */
import { afterEach, describe, expect, it } from "vitest";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import * as Effect from "effect/Effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { computeLpHealthKpis } from "../engine/lp-health-kpis.js";
import { buildReportAnalytics } from "../engine/report-analytics.js";
import { validateCliEnvelope } from "../engine/harness-contracts.js";
import type { JsonValue } from "../engine/types.js";
import { readForensicsReport } from "../cli/forensics.js";
import { makePosition } from "./helpers.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = 1_000 * DAY_MS;
const POOL = "PoolLpHealth11111111111111111111111111111111";

describe("computeLpHealthKpis", () => {
  it("computes fee retention and round-trip rate over priced closes", () => {
    const kpis = computeLpHealthKpis([
      { realizedPnlUsd: 20, claimedFeesUsd: 3, claimedRewardsUsd: 1 },
      { realizedPnlUsd: -10, claimedFeesUsd: 2, claimedRewardsUsd: 0 },
      { realizedPnlUsd: 0, claimedFeesUsd: 0, claimedRewardsUsd: 0 },
      { realizedPnlUsd: null, claimedFeesUsd: 7, claimedRewardsUsd: 0 },
    ]);
    expect(kpis.pricedCloses).toBe(3);
    expect(kpis.unpricedCloses).toBe(1);
    // Gross fees are fee-pure: rewards are excluded from the denominator.
    expect(kpis.grossFeesUsd).toBe(5);
    expect(kpis.netRealizedPnlUsd).toBe(10);
    expect(kpis.feeRetentionRatio).toBeCloseTo(2, 12);
    // The -10 close earned fees and still ended negative: a round trip.
    expect(kpis.roundtripCloses).toBe(1);
    expect(kpis.roundtripRate).toBeCloseTo(1 / 3, 12);
  });

  it("reports null ratios when there are no fees / no priced closes", () => {
    expect(computeLpHealthKpis([])).toEqual({
      feeRetentionRatio: null,
      roundtripRate: null,
      roundtripCloses: 0,
      pricedCloses: 0,
      unpricedCloses: 0,
      grossFeesUsd: 0,
      netRealizedPnlUsd: 0,
    });
    const noFees = computeLpHealthKpis([{ realizedPnlUsd: -5, claimedFeesUsd: 0 }]);
    expect(noFees.feeRetentionRatio).toBeNull();
    // A fee-less loss is not a give-back round trip.
    expect(noFees.roundtripCloses).toBe(0);
    expect(noFees.roundtripRate).toBe(0);
  });

  it("never fabricates fee income from an unmeasured fee column", () => {
    const kpis = computeLpHealthKpis([
      { realizedPnlUsd: -5, claimedFeesUsd: null },
      { realizedPnlUsd: 4, claimedFeesUsd: null },
    ]);
    expect(kpis.grossFeesUsd).toBe(0);
    expect(kpis.feeRetentionRatio).toBeNull();
    expect(kpis.roundtripCloses).toBe(0);
  });
});

// ─── Forensics wiring ────────────────────────────────────────────────────────

const SCHEMA = `
  CREATE TABLE audit (
    id TEXT PRIMARY KEY, timestamp INTEGER, cycle_id TEXT, pool_address TEXT,
    action TEXT, confidence REAL, reasoning TEXT, metrics_json TEXT,
    risk_result_json TEXT, executed INTEGER, paper_trading INTEGER,
    tx_signature TEXT, error TEXT, rule_ids_json TEXT, policy_version TEXT, position_id TEXT
  );
  CREATE TABLE positions (
    position_id TEXT PRIMARY KEY, pool_address TEXT NOT NULL, position_pubkey TEXT,
    deposited_usd REAL, current_value_usd REAL, token_x_symbol TEXT, token_y_symbol TEXT,
    active_bin_id INTEGER, lower_bin_id INTEGER, upper_bin_id INTEGER, timestamp INTEGER,
    out_of_range_since INTEGER, oor_cycle_count INTEGER DEFAULT 0,
    last_fee_claim_at INTEGER DEFAULT 0, trailing_stop_threshold REAL,
    highest_value_usd REAL, last_rebalance_at INTEGER DEFAULT 0, paper_exited_at INTEGER,
    entry_signal_timestamp INTEGER, entry_signal_snapshot_id INTEGER, entry_price_usd REAL,
    entry_amount_x_usd REAL, entry_amount_y_usd REAL,
    cumulative_fees_claimed_usd REAL NOT NULL DEFAULT 0,
    cumulative_rewards_claimed_usd REAL NOT NULL DEFAULT 0,
    closed_at INTEGER, realized_pnl_usd REAL
  );
`;

let tempDir: string | null = null;

function makeForensicsDb(): string {
  tempDir = mkdtempSync(join(tmpdir(), "prism-lp-health-"));
  const dbPath = join(tempDir, "prism.db");
  const db = new Database(dbPath);
  db.exec(SCHEMA);
  db.close();
  return dbPath;
}

function insertClosed(
  dbPath: string,
  row: {
    id: string;
    realized: number | null;
    fees: number;
    rewards?: number;
    closedAt: number | null;
  },
): void {
  const db = new Database(dbPath);
  db.query(
    `INSERT INTO positions (position_id, pool_address, timestamp, closed_at, realized_pnl_usd,
      deposited_usd, token_x_symbol, token_y_symbol, cumulative_fees_claimed_usd,
      cumulative_rewards_claimed_usd)
     VALUES (?, ?, ?, ?, ?, 100, 'SOL', 'USDC', ?, ?)`,
  ).run(row.id, POOL, NOW - 5 * DAY_MS, row.closedAt, row.realized, row.fees, row.rewards ?? 0);
  db.close();
}

afterEach(() => {
  if (tempDir !== null) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

describe("prism forensics --json LP health KPIs", () => {
  it("attaches feeRetentionRatio/roundtripRate over the economic closed cohort", async () => {
    const dbPath = makeForensicsDb();
    // Two priced closes (one win, one fee-positive loss) + one unpriced close.
    insertClosed(dbPath, { id: "win", realized: 10, fees: 5, closedAt: NOW - DAY_MS });
    insertClosed(dbPath, { id: "roundtrip", realized: -15, fees: 5, closedAt: NOW - 2 * DAY_MS });
    insertClosed(dbPath, {
      id: "unpriced",
      realized: null,
      fees: 2,
      closedAt: NOW - 3 * DAY_MS,
    });
    // Outside the 30d window: must not enter the KPIs.
    insertClosed(dbPath, { id: "old", realized: 100, fees: 50, closedAt: NOW - 60 * DAY_MS });

    const report = await readForensicsReport(
      dbPath,
      { now: NOW, windowDays: 30 },
      { binary: null },
    );
    expect(report.closes).toBe(3);
    expect(report.lpHealth).toEqual({
      feeRetentionRatio: -0.5,
      roundtripRate: 0.5,
      roundtripCloses: 1,
      pricedCloses: 2,
      unpricedCloses: 1,
      grossFeesUsd: 10,
      netRealizedPnlUsd: -5,
    });
  });

  it("keeps the KPIs unknown (null) when the ledger predates fee columns", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "prism-lp-health-legacy-"));
    const dbPath = join(tempDir, "prism.db");
    const db = new Database(dbPath);
    // A minimal legacy schema without cumulative_* columns or position_events.
    db.exec(`
      CREATE TABLE positions (
        position_id TEXT PRIMARY KEY, pool_address TEXT NOT NULL, position_pubkey TEXT,
        deposited_usd REAL, current_value_usd REAL, token_x_symbol TEXT, token_y_symbol TEXT,
        active_bin_id INTEGER, lower_bin_id INTEGER, upper_bin_id INTEGER, timestamp INTEGER,
        out_of_range_since INTEGER, oor_cycle_count INTEGER DEFAULT 0,
        last_fee_claim_at INTEGER DEFAULT 0, trailing_stop_threshold REAL,
        highest_value_usd REAL, last_rebalance_at INTEGER DEFAULT 0, paper_exited_at INTEGER,
        entry_signal_timestamp INTEGER, entry_signal_snapshot_id INTEGER, entry_price_usd REAL,
        entry_amount_x_usd REAL, entry_amount_y_usd REAL, closed_at INTEGER, realized_pnl_usd REAL
      );
      INSERT INTO positions (position_id, pool_address, timestamp, closed_at, realized_pnl_usd, deposited_usd)
        VALUES ('legacy', '${POOL}', ${NOW - DAY_MS}, ${NOW - 1000}, -3, 100);
    `);
    db.close();

    const report = await readForensicsReport(dbPath, { now: NOW, all: true }, { binary: null });
    expect(report.lpHealth?.pricedCloses).toBe(1);
    expect(report.lpHealth?.grossFeesUsd).toBe(0);
    expect(report.lpHealth?.feeRetentionRatio).toBeNull();
  });
});

// ─── Report wiring ───────────────────────────────────────────────────────────

describe("prism report --json LP health KPIs", () => {
  it("adds the ratios to performance and still validates the frozen envelope", async () => {
    const layer = DbLive(":memory:");
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      const seed = (overrides: Parameters<typeof makePosition>[0]) =>
        db.savePosition(
          makePosition({
            poolAddress: POOL,
            currentValueUsd: 100,
            entryPriceUsd: 150,
            timestamp: NOW - 12 * 3_600_000,
            ...overrides,
          }),
        );
      yield* seed({
        positionId: "kpi-win",
        positionPubKey: "kpi-win",
        depositedUsd: 100,
        closedAt: NOW - 3 * 3_600_000,
        realizedPnlUsd: 20,
        cumulativeFeesClaimedUsd: 3,
      });
      yield* seed({
        positionId: "kpi-roundtrip",
        positionPubKey: "kpi-roundtrip",
        depositedUsd: 100,
        closedAt: NOW - 2 * 3_600_000,
        realizedPnlUsd: -10,
        cumulativeFeesClaimedUsd: 2,
      });
      yield* seed({
        positionId: "kpi-unpriced",
        positionPubKey: "kpi-unpriced",
        depositedUsd: 50,
        closedAt: NOW - 3_600_000,
        realizedPnlUsd: null,
        cumulativeFeesClaimedUsd: 4,
      });
      return yield* buildReportAnalytics({ db, nowMs: NOW });
    });
    const report = await Effect.runPromise(Effect.provide(effect, layer));

    expect(report.performance.feeRetentionRatio).toBeCloseTo(2, 12);
    expect(report.performance.roundtripRate).toBeCloseTo(0.5, 12);
    expect(report.performance.roundtripTrades).toBe(1);
    expect(report.performance.pricedTrades).toBe(2);
    expect(report.performance.unpricedTrades).toBe(1);

    // SAFETY: JSON round-trip yields the JSON graph `prism report --json` validates.
    const json = JSON.parse(JSON.stringify(report)) as JsonValue;
    const validation = validateCliEnvelope("report", json);
    expect(validation.issues).toEqual([]);
    expect(validation.ok).toBe(true);
  });
});
