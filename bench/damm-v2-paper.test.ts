import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  evaluateDammV2PaperCohort,
  renderDammV2CohortReport,
  type DammV2PaperConfig,
  type DammV2PoolSeries,
  type DammV2PoolSnapshot,
  type DammV2PromotionThresholds,
} from "../engine/venues/damm-v2-paper.js";
import { initializeDatabase, upsertDiscoveredPools } from "../ops/damm-recorder.js";

const HOUR_MS = 3_600_000;
const HOUR_SEC = 3_600;
const T0_SEC = 1_700_000_000;
const T0_MS = T0_SEC * 1_000;
const CREATED_MS = T0_MS - 10 * HOUR_MS;
const SCRIPT = path.join(fileURLToPath(new URL("..", import.meta.url)), "ops", "damm-v2-eval.ts");

const PROMOTION_THRESHOLDS: DammV2PromotionThresholds = {
  minClosedCount: 20,
  minProfitFactor: 1.1,
  minNetPnlUsd: 0,
  maxDrawdownPct: 20,
  maxUnpricedSkipped: 0,
};

function config(overrides: Partial<DammV2PaperConfig> = {}): Partial<DammV2PaperConfig> {
  return {
    portfolioUsd: 1_000,
    entrySizeUsd: 100,
    maxOpenPositions: 1,
    refreshIntervalMs: HOUR_MS,
    minTvlUsd: 0,
    minVolume24hUsd: 0,
    minFeeAprPct: 0,
    minPoolAgeHours: 0,
    maxPoolAgeHours: 24 * 30,
    takeProfitPct: 0.1,
    stopLossPct: 0.25,
    maxHoldMs: 24 * HOUR_MS,
    feeDecayExitRatio: 0.5,
    feeDecayMinHoldMs: 2 * HOUR_MS,
    entrySwapCostPct: 0.005,
    exitSwapCostPct: 0.005,
    txCostUsd: 0.001,
    rangeHalfWidthPct: null,
    rangeConcentrationCap: 5,
    ...overrides,
  };
}

function snapshot(tsSec: number, overrides: Partial<DammV2PoolSnapshot> = {}): DammV2PoolSnapshot {
  return {
    tsSec,
    priceUsd: 100,
    tvlUsd: 1_000_000,
    volume24hUsd: 1_000_000,
    fees24hUsd: 0,
    poolCreatedAtMs: CREATED_MS,
    ...overrides,
  };
}

function series(
  poolAddress: string,
  snapshots: ReadonlyArray<DammV2PoolSnapshot>,
): DammV2PoolSeries {
  return { poolAddress, snapshots };
}

function winSeries(poolAddress: string, startSec: number, fees24hUsd: number): DammV2PoolSeries {
  return series(poolAddress, [
    snapshot(startSec, { fees24hUsd: 0 }),
    snapshot(startSec + 25 * HOUR_SEC, { fees24hUsd }),
  ]);
}

function lossSeries(poolAddress: string, startSec: number): DammV2PoolSeries {
  return series(poolAddress, [
    snapshot(startSec, { fees24hUsd: 0 }),
    snapshot(startSec + HOUR_SEC, { priceUsd: 10 }),
  ]);
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

interface CliRun {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runEval(args: ReadonlyArray<string>): CliRun {
  const observed = Bun.spawnSync([process.execPath, SCRIPT, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  return {
    exitCode: observed.exitCode ?? -1,
    stdout: new TextDecoder().decode(observed.stdout),
    stderr: new TextDecoder().decode(observed.stderr),
  };
}

describe("constant-product IL math", () => {
  it("matches 2*sqrt(r)/(1+r) exactly and is symmetric for 2x up and 0.5x down", () => {
    const expectedRatio = (2 * Math.sqrt(2)) / 3;
    const expectedIlPct = (expectedRatio - 1) * 100;

    const up = evaluateDammV2PaperCohort({
      pools: [
        series("PoolUp", [
          snapshot(T0_SEC, { priceUsd: 100 }),
          snapshot(T0_SEC + HOUR_SEC, { priceUsd: 200 }),
          snapshot(T0_SEC + 25 * HOUR_SEC, { priceUsd: 200 }),
        ]),
      ],
      config: config(),
    });
    const down = evaluateDammV2PaperCohort({
      pools: [
        series("PoolDown", [
          snapshot(T0_SEC, { priceUsd: 100 }),
          snapshot(T0_SEC + HOUR_SEC, { priceUsd: 50 }),
          snapshot(T0_SEC + 25 * HOUR_SEC, { priceUsd: 50 }),
        ]),
      ],
      config: config(),
    });

    const upPosition = up.positions[0];
    const downPosition = down.positions[0];
    expect(upPosition).toBeDefined();
    expect(downPosition).toBeDefined();
    if (upPosition === undefined || downPosition === undefined) return;
    expect(upPosition.status).toBe("closed");
    expect(upPosition.exitReason).toBe("max-hold");
    expect(downPosition.exitReason).toBe("max-hold");

    expect(upPosition.depositedUsd).toBe(100);
    expect(upPosition.currentValueUsd).toBeCloseTo(100 * expectedRatio, 10);
    expect(downPosition.currentValueUsd).toBeCloseTo(100 * expectedRatio, 10);
    expect((upPosition.currentValueUsd / upPosition.depositedUsd - 1) * 100).toBeCloseTo(
      expectedIlPct,
      10,
    );
    expect(expectedIlPct).toBeCloseTo(-5.71909584179365, 10);

    const expectedRealized = (depositedUsd: number, valueUsd: number): number =>
      valueUsd - (valueUsd * 0.005 + 0.001) - depositedUsd - (depositedUsd * 0.005 + 0.001);
    expect(upPosition.realizedPnlUsd).toBeCloseTo(expectedRealized(100, 100 * expectedRatio), 10);
    expect(downPosition.realizedPnlUsd).toBeCloseTo(upPosition.realizedPnlUsd ?? 0, 10);
    expect(up.closedCount).toBe(1);
    expect(up.openCount).toBe(0);
  });

  it("values an unchanged price at exactly the deposit (zero IL)", () => {
    const report = evaluateDammV2PaperCohort({
      pools: [series("PoolFlat", [snapshot(T0_SEC), snapshot(T0_SEC + 25 * HOUR_SEC)])],
      config: config(),
    });
    const position = report.positions[0];
    expect(position).toBeDefined();
    if (position === undefined) return;
    expect(position.currentValueUsd).toBeCloseTo(100, 10);
    // Only modeled entry + exit costs debit the flat round trip.
    expect(position.realizedPnlUsd).toBeCloseTo(-1.002, 10);
  });

  it("uses the concentrated-liquidity curve when a bounded range is configured", () => {
    const halfWidth = 0.1;
    const lower = 100 * (1 - halfWidth);
    const upper = 100 * (1 + halfWidth);
    const entryValue = (1 / 10 - 1 / Math.sqrt(upper)) * 100 + (10 - Math.sqrt(lower));
    const upperValue = Math.sqrt(upper) - Math.sqrt(lower);
    const expectedValue = 100 * (upperValue / entryValue);

    const report = evaluateDammV2PaperCohort({
      pools: [
        series("PoolRange", [
          snapshot(T0_SEC, { priceUsd: 100 }),
          snapshot(T0_SEC + 25 * HOUR_SEC, { priceUsd: upper }),
        ]),
      ],
      config: config({ rangeHalfWidthPct: halfWidth }),
    });
    const position = report.positions[0];
    expect(position).toBeDefined();
    if (position === undefined) return;
    expect(position.lowerPriceUsd).toBeCloseTo(lower, 10);
    expect(position.upperPriceUsd).toBeCloseTo(upper, 10);
    expect(position.currentValueUsd).toBeCloseTo(expectedValue, 10);
    // Bounded concentration holds more of the 10% move than a full-range LP would.
    const fullRangeValue = 100 * ((2 * Math.sqrt(1.1)) / (1 + 1.1));
    expect(position.currentValueUsd).toBeGreaterThan(fullRangeValue);
    expect(position.currentValueUsd).toBeGreaterThan(100);
  });
});

describe("fee accrual + cost accounting", () => {
  it("accrues positionShare * intervalFeesUsd and reports fee retention after costs", () => {
    const report = evaluateDammV2PaperCohort({
      pools: [
        series("PoolFees", [
          snapshot(T0_SEC, { fees24hUsd: 0 }),
          snapshot(T0_SEC + HOUR_SEC, { fees24hUsd: 960_000 }),
          snapshot(T0_SEC + 25 * HOUR_SEC, { fees24hUsd: 960_000 }),
        ]),
      ],
      config: config(),
    });
    const position = report.positions[0];
    expect(position).toBeDefined();
    if (position === undefined) return;

    // share = 100 / 1_000_000 = 0.0001; interval fees = 960k/24 = 40k; 1h + 2h cap = 3 * 4 = 12.
    expect(position.accruedFeesUsd).toBeCloseTo(12, 10);
    expect(position.exitReason).toBe("take-profit");
    // realized = 100 value + 12 fees - 0.501 exit - 100 deposit - 0.501 entry
    expect(position.realizedPnlUsd).toBeCloseTo(10.998, 10);
    expect(report.grossFeesUsd).toBeCloseTo(12, 10);
    expect(report.totalCostsUsd).toBeCloseTo(1.002, 10);
    expect(report.feeRetentionPct).toBeCloseTo(((12 - 1.002) / 12) * 100, 10);
    expect(report.netPnlUsd).toBeCloseTo(10.998, 10);
    expect(report.wins).toBe(1);
    expect(report.winRatePct).toBe(100);
  });

  it("caps accrual at the measured pool interval fees (share never exceeds 100%)", () => {
    const report = evaluateDammV2PaperCohort({
      pools: [
        series("PoolCap", [
          snapshot(T0_SEC, { tvlUsd: 50, fees24hUsd: 0 }),
          snapshot(T0_SEC + HOUR_SEC, { tvlUsd: 50, fees24hUsd: 24_000 }),
        ]),
      ],
      config: config({ takeProfitPct: 1_000 }),
    });
    const position = report.positions[0];
    expect(position).toBeDefined();
    if (position === undefined) return;
    // position size 100 > TVL 50 -> share capped at 1; 1h interval pool fees = 1_000.
    expect(position.status).toBe("open");
    expect(position.accruedFeesUsd).toBeCloseTo(1_000, 10);
  });

  it("does not fabricate fees when a snapshot's measured fees are unknown", () => {
    const report = evaluateDammV2PaperCohort({
      pools: [
        series("PoolUnknownFees", [
          snapshot(T0_SEC, { fees24hUsd: 10_000 }),
          snapshot(T0_SEC + HOUR_SEC, { fees24hUsd: null, priceUsd: 100 }),
        ]),
      ],
      config: config({ minFeeAprPct: 50 }),
    });
    const position = report.positions[0];
    expect(position).toBeDefined();
    if (position === undefined) return;
    expect(position.status).toBe("open");
    expect(position.accruedFeesUsd).toBe(0);
    expect(report.closedCount).toBe(0);
    expect(report.openCount).toBe(1);
  });
});

describe("fail-closed admission gates", () => {
  it("rejects unknown/non-finite/NaN price, TVL, volume, fees and age with explicit reasons", () => {
    const base = config({
      minTvlUsd: 100,
      minVolume24hUsd: 10,
      minFeeAprPct: 50,
      minPoolAgeHours: 1,
      maxPoolAgeHours: 24,
    });
    const validFields = {
      priceUsd: 100,
      tvlUsd: 100_000,
      volume24hUsd: 1_000,
      fees24hUsd: 10_000,
      poolCreatedAtMs: T0_MS - 10 * HOUR_MS,
    };
    const pools: DammV2PoolSeries[] = [
      series("RejectPriceNaN", [snapshot(T0_SEC, { ...validFields, priceUsd: Number.NaN })]),
      series("RejectTvlZero", [snapshot(T0_SEC, { ...validFields, tvlUsd: 0 })]),
      series("RejectTvlBelow", [snapshot(T0_SEC, { ...validFields, tvlUsd: 50 })]),
      series("RejectVolumeUnknown", [snapshot(T0_SEC, { ...validFields, volume24hUsd: null })]),
      series("RejectVolumeBelow", [snapshot(T0_SEC, { ...validFields, volume24hUsd: 1 })]),
      series("RejectFeesUnknown", [snapshot(T0_SEC, { ...validFields, fees24hUsd: null })]),
      series("RejectFeeAprLow", [snapshot(T0_SEC, { ...validFields, fees24hUsd: 10 })]),
      series("RejectAgeUnknown", [snapshot(T0_SEC, { ...validFields, poolCreatedAtMs: null })]),
      series("RejectAgeYoung", [snapshot(T0_SEC, { ...validFields, poolCreatedAtMs: T0_MS })]),
      series("RejectAgeOld", [
        snapshot(T0_SEC, { ...validFields, poolCreatedAtMs: T0_MS - 48 * HOUR_MS }),
      ]),
      series("RejectRange", [snapshot(T0_SEC, { ...validFields })]),
    ];

    const report = evaluateDammV2PaperCohort({
      pools,
      config: { ...base, rangeHalfWidthPct: 1.5 },
    });
    expect(report.closedCount).toBe(0);
    expect(report.openCount).toBe(0);
    const counts = new Map(report.gateRejections.map((row) => [row.reason, row.count]));
    expect(counts.get("price-unknown")).toBe(1);
    expect(counts.get("tvl-unknown")).toBe(1);
    expect(counts.get("tvl-below-min")).toBe(1);
    expect(counts.get("volume-unknown")).toBe(1);
    expect(counts.get("volume-below-min")).toBe(1);
    expect(counts.get("fees-unknown")).toBe(1);
    expect(counts.get("fee-apr-below-min")).toBe(1);
    expect(counts.get("pool-age-unknown")).toBe(1);
    expect(counts.get("pool-age-below-min")).toBe(1);
    expect(counts.get("pool-age-above-max")).toBe(1);
    expect(counts.get("range-invalid")).toBe(1);
    // Every gate count is total rejections, one per rejected pool snapshot.
    expect(report.gateRejections.reduce((sum, row) => sum + row.count, 0)).toBe(11);
  });

  it("counts unpriced price marks on an open position as unpricedSkipped and leaves the mark stale", () => {
    const report = evaluateDammV2PaperCohort({
      pools: [
        series("PoolUnpriced", [
          snapshot(T0_SEC, { fees24hUsd: 0 }),
          snapshot(T0_SEC + HOUR_SEC, { priceUsd: Number.NaN }),
        ]),
      ],
      config: config(),
    });
    expect(report.openCount).toBe(1);
    expect(report.unpricedSkipped).toBe(1);
    const position = report.positions[0];
    expect(position).toBeDefined();
    if (position === undefined) return;
    expect(position.currentValueUsd).toBe(100);
    expect(position.lastMarkedAtMs).toBe(T0_MS);
    expect(report.promotionReadiness.ready).toBe(false);
    expect(
      report.promotionReadiness.unmetCriteria.some((c) => c.startsWith("unpricedSkipped")),
    ).toBe(true);
  });

  it("rejects malformed snapshot timestamps and duplicate pool+timestamp pairs deterministically", () => {
    const report = evaluateDammV2PaperCohort({
      pools: [
        series("PoolDup", [
          snapshot(T0_SEC, { fees24hUsd: 0 }),
          snapshot(T0_SEC, { fees24hUsd: 0 }),
          snapshot(Number.NaN, { fees24hUsd: 0 }),
          snapshot(T0_SEC + 25 * HOUR_SEC, { fees24hUsd: 0 }),
        ]),
      ],
      config: config(),
    });
    expect(report.invalidSnapshotsSkipped).toBe(1);
    expect(report.duplicateSnapshotsSkipped).toBe(1);
    expect(report.snapshotsProcessed).toBe(2);
    expect(report.closedCount).toBe(1);
  });
});

describe("exit rules and open-vs-closed separation", () => {
  it("closes on stop-loss before fees can rescue the position", () => {
    const report = evaluateDammV2PaperCohort({
      pools: [
        series("PoolStop", [
          snapshot(T0_SEC, { fees24hUsd: 0 }),
          snapshot(T0_SEC + HOUR_SEC, { priceUsd: 10 }),
        ]),
      ],
      config: config(),
    });
    const position = report.positions[0];
    expect(position).toBeDefined();
    if (position === undefined) return;
    expect(position.exitReason).toBe("stop-loss");
    expect(position.closedAtMs).toBe(T0_MS + HOUR_MS);
    expect(position.realizedPnlUsd ?? 0).toBeLessThan(0);
  });

  it("closes on take-profit when accrued measured fees push equity past the target", () => {
    const report = evaluateDammV2PaperCohort({
      pools: [
        series("PoolTakeProfit", [
          snapshot(T0_SEC, { fees24hUsd: 0 }),
          snapshot(T0_SEC + HOUR_SEC, { fees24hUsd: 3_600_000 }),
        ]),
      ],
      config: config(),
    });
    const position = report.positions[0];
    expect(position).toBeDefined();
    if (position === undefined) return;
    // 15 USD accrued clears the 10 USD take-profit target after entry cost.
    expect(position.exitReason).toBe("take-profit");
    expect(position.realizedPnlUsd ?? 0).toBeGreaterThan(0);
  });

  it("closes on fee-decay after the minimum hold when measured fee APR collapses", () => {
    const report = evaluateDammV2PaperCohort({
      pools: [
        series("PoolFeeDecay", [
          snapshot(T0_SEC, { fees24hUsd: 10_000 }),
          snapshot(T0_SEC + 3 * HOUR_SEC, { fees24hUsd: 1_000 }),
        ]),
      ],
      config: config({ minFeeAprPct: 50 }),
    });
    const position = report.positions[0];
    expect(position).toBeDefined();
    if (position === undefined) return;
    expect(position.exitReason).toBe("fee-decay");
    expect(position.closedAtMs).toBe(T0_MS + 3 * HOUR_MS);
  });

  it("closes on max-hold when no other exit fires", () => {
    const report = evaluateDammV2PaperCohort({
      pools: [series("PoolMaxHold", [snapshot(T0_SEC), snapshot(T0_SEC + 25 * HOUR_SEC)])],
      config: config(),
    });
    const position = report.positions[0];
    expect(position).toBeDefined();
    if (position === undefined) return;
    expect(position.exitReason).toBe("max-hold");
    expect(position.closedAtMs).toBe(T0_MS + 25 * HOUR_MS);
  });

  it("never conflates open positions with closed-trade metrics", () => {
    const report = evaluateDammV2PaperCohort({
      pools: [
        series("PoolOpen", [
          snapshot(T0_SEC, { fees24hUsd: 0 }),
          snapshot(T0_SEC + HOUR_SEC, { fees24hUsd: 0 }),
        ]),
        series("PoolClosed", [
          snapshot(T0_SEC, { fees24hUsd: 0 }),
          snapshot(T0_SEC + 25 * HOUR_SEC, { fees24hUsd: 0 }),
        ]),
      ],
      config: config({ maxOpenPositions: 2, portfolioUsd: 1_000 }),
    });
    expect(report.closedCount).toBe(1);
    expect(report.openCount).toBe(1);
    expect(report.positions).toHaveLength(2);
    const closed = report.positions.find((position) => position.status === "closed");
    const open = report.positions.find((position) => position.status === "open");
    expect(closed).toBeDefined();
    expect(open).toBeDefined();
    if (closed === undefined || open === undefined) return;

    expect(report.netPnlUsd).toBeCloseTo(closed.realizedPnlUsd ?? 0, 10);
    expect(report.wins + report.losses + report.flatCount).toBe(report.closedCount);
    expect(report.openDepositedUsd).toBe(100);
    expect(report.openValueUsd).toBeCloseTo(100, 10);
    expect(report.openFeesUsd).toBe(0);
    expect(report.openUnrealizedPnlUsd).toBeCloseTo(-0.501, 10);
    expect(open.realizedPnlUsd).toBeNull();
    expect(open.unrealizedPnlUsd).not.toBeNull();
    expect(closed.unrealizedPnlUsd).toBeNull();
    expect(closed.realizedPnlUsd).toBeCloseTo(-1.002, 10);
  });
});

describe("promotion-readiness gate", () => {
  it("fails closed with fewer than 20 closed trades", () => {
    const pools = Array.from({ length: 19 }, (_, index) =>
      winSeries(`WinPool${String(index)}`, T0_SEC, 960_000),
    );
    const report = evaluateDammV2PaperCohort({
      pools,
      config: config({ maxOpenPositions: 30, portfolioUsd: 100_000 }),
      promotion: PROMOTION_THRESHOLDS,
    });
    expect(report.promotionReadiness.thresholds).toEqual(PROMOTION_THRESHOLDS);
    expect(report.closedCount).toBe(19);
    expect(report.netPnlUsd).toBeGreaterThan(0);
    expect(report.promotionReadiness.ready).toBe(false);
    expect(report.promotionReadiness.unmetCriteria).toHaveLength(1);
    expect(report.promotionReadiness.unmetCriteria[0]).toContain("closedCount");
  });

  it("fails closed with 20 negative-EV closed trades", () => {
    const pools = Array.from({ length: 20 }, (_, index) =>
      lossSeries(`LossPool${String(index)}`, T0_SEC),
    );
    const report = evaluateDammV2PaperCohort({
      pools,
      config: config({ maxOpenPositions: 30, portfolioUsd: 100_000 }),
    });
    expect(report.closedCount).toBe(20);
    expect(report.netPnlUsd).toBeLessThan(0);
    expect(report.profitFactor).toBe(0);
    expect(report.promotionReadiness.ready).toBe(false);
    const unmet = report.promotionReadiness.unmetCriteria.join("\n");
    expect(unmet).toContain("netPnlUsd");
    expect(unmet).toContain("profitFactor");
    expect(unmet).toContain("maxDrawdownPct");
  });

  it("passes with 20 closed trades, positive net PnL and profit factor > 1.1", () => {
    const pools = [
      ...Array.from({ length: 18 }, (_, index) =>
        winSeries(`WinPool${String(index)}`, T0_SEC, 960_000),
      ),
      lossSeries("LossPoolA", T0_SEC),
      lossSeries("LossPoolB", T0_SEC),
    ];
    const report = evaluateDammV2PaperCohort({
      pools,
      config: config({ maxOpenPositions: 30, portfolioUsd: 100_000 }),
    });
    expect(report.closedCount).toBe(20);
    expect(report.openCount).toBe(0);
    expect(report.wins).toBe(18);
    expect(report.losses).toBe(2);
    expect(report.winRatePct).toBeCloseTo(90, 10);
    expect(report.netPnlUsd).toBeGreaterThan(0);
    expect(report.profitFactor).not.toBeNull();
    expect(report.profitFactorUnbounded).toBe(false);
    expect(report.profitFactor ?? 0).toBeGreaterThan(1.1);
    expect(report.maxDrawdownPct).not.toBeNull();
    expect(report.maxDrawdownPct ?? 100).toBeLessThanOrEqual(20);
    expect(report.unpricedSkipped).toBe(0);
    expect(report.promotionReadiness.unmetCriteria).toEqual([]);
    expect(report.promotionReadiness.ready).toBe(true);
    expect(report.promotionReadiness.criteria.every((criterion) => criterion.pass)).toBe(true);
  });

  it("renders a deterministic text report alongside the JSON report", () => {
    const report = evaluateDammV2PaperCohort({
      pools: [winSeries("WinPoolText", T0_SEC, 960_000)],
      config: config(),
    });
    const text = renderDammV2CohortReport(report);
    expect(text).toContain("Meteora DAMM v2 (cp-amm) paper cohort");
    expect(text).toContain("closed=1 open=0 wins=1 losses=0 flat=0 winRate=100.00%");
    expect(text).toContain("promotionReadiness=NOT READY");
    expect(text).toContain("[FAIL] closedCount: actual 1; required >= 20");
    expect(text).toContain("gateRejections:");
    expect(text).toBe(renderDammV2CohortReport(report));
  });
});

describe("ops/damm-v2-eval read-only CLI over recorder-shaped captures", () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "prism-damm-v2-eval-"));

  function seedRecorderDb(dbPath: string, withFees: boolean): void {
    const db = new Database(dbPath, { create: true, readwrite: true });
    try {
      initializeDatabase(db);
      if (withFees) {
        db.exec("ALTER TABLE bars ADD COLUMN fees_usd REAL;");
      }
      upsertDiscoveredPools(
        db,
        [
          {
            address: "DammRecorderPool111",
            name: "TEST / SOL",
            createdAtMs: CREATED_MS,
            token0Mint: null,
            token1Mint: null,
            geckoReserveUsd: null,
            geckoVolume24hUsd: 10_000,
          },
        ],
        T0_MS,
      );
      db.query(
        "UPDATE pools SET dex_liquidity_usd = 50_000, gecko_volume24h_usd = 10_000 WHERE address = ?",
      ).run("DammRecorderPool111");
      const insert = withFees
        ? db.query(
            "INSERT INTO bars (pool, ts_sec, open, high, low, close, volume_usd, fees_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          )
        : db.query(
            "INSERT INTO bars (pool, ts_sec, open, high, low, close, volume_usd) VALUES (?, ?, ?, ?, ?, ?, ?)",
          );
      const rows: ReadonlyArray<readonly [number, number, number]> = [
        [T0_SEC, 100, 10_000],
        [T0_SEC + HOUR_SEC, 200, 10_000],
        [T0_SEC + 25 * HOUR_SEC, 200, 10_000],
      ];
      for (const [tsSec, price, volume] of rows) {
        if (withFees) {
          insert.run("DammRecorderPool111", tsSec, price, price, price, price, volume, 1_000);
        } else {
          insert.run("DammRecorderPool111", tsSec, price, price, price, price, volume);
        }
      }
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } finally {
      db.close();
    }
  }

  it("fails closed when the recorder capture contains no measured fee column", () => {
    const dbPath = path.join(tempRoot, "no-fees.db");
    seedRecorderDb(dbPath, false);
    const before = sha256File(dbPath);
    const run = runEval(["--db", dbPath, "--json"]);
    expect(run.exitCode, run.stderr).toBe(0);
    expect(sha256File(dbPath)).toBe(before);
    // SAFETY: the CLI emitted JSON for the DammV2PaperCohortReport shape asserted below.
    const report = JSON.parse(run.stdout) as {
      readonly closedCount: number;
      readonly openCount: number;
      readonly gateRejections: ReadonlyArray<{ readonly reason: string; readonly count: number }>;
      readonly promotionReadiness: { readonly ready: boolean };
    };
    expect(report.closedCount).toBe(0);
    expect(report.openCount).toBe(0);
    expect(report.gateRejections).toEqual([{ reason: "fees-unknown", count: 3 }]);
    expect(report.promotionReadiness.ready).toBe(false);
  });

  it("evaluates a recorder capture with recorded bar fees strictly read-only", () => {
    const dbPath = path.join(tempRoot, "with-fees.db");
    seedRecorderDb(dbPath, true);
    const before = sha256File(dbPath);
    const jsonRun = runEval(["--db", dbPath, "--json"]);
    expect(jsonRun.exitCode, jsonRun.stderr).toBe(0);
    expect(sha256File(dbPath)).toBe(before);
    // SAFETY: the CLI emitted JSON for the DammV2PaperCohortReport shape asserted below.
    const report = JSON.parse(jsonRun.stdout) as {
      readonly venue: string;
      readonly closedCount: number;
      readonly openCount: number;
      readonly positions: ReadonlyArray<{
        readonly exitReason: string;
        readonly poolAddress: string;
        readonly status: string;
      }>;
      readonly snapshotsProcessed: number;
    };
    expect(report.venue).toBe("meteora-damm-v2");
    expect(report.closedCount).toBe(1);
    expect(report.openCount).toBe(0);
    expect(report.snapshotsProcessed).toBe(3);
    expect(report.positions[0]).toMatchObject({
      exitReason: "max-hold",
      poolAddress: "DammRecorderPool111",
      status: "closed",
    });

    const textRun = runEval(["--db", dbPath]);
    expect(textRun.exitCode, textRun.stderr).toBe(0);
    expect(textRun.stdout).toContain("Meteora DAMM v2 (cp-amm) paper cohort");
    expect(textRun.stdout).toContain("closed=1 open=0");
  });

  it("evaluates a JSON snapshot file and rejects invalid inputs cleanly", () => {
    const snapshotsPath = path.join(tempRoot, "snapshots.json");
    writeFileSync(
      snapshotsPath,
      JSON.stringify({
        pools: [
          series("JsonPool", [
            snapshot(T0_SEC, { fees24hUsd: 96_000 }),
            snapshot(T0_SEC + 25 * HOUR_SEC, { fees24hUsd: 96_000 }),
          ]),
        ],
      }),
    );
    const jsonRun = runEval(["--snapshots", snapshotsPath, "--json"]);
    expect(jsonRun.exitCode, jsonRun.stderr).toBe(0);
    // SAFETY: the CLI emitted JSON for the DammV2PaperCohortReport shape asserted below.
    const report = JSON.parse(jsonRun.stdout) as {
      readonly closedCount: number;
      readonly positions: ReadonlyArray<{ readonly poolAddress: string }>;
    };
    expect(report.closedCount).toBe(1);
    expect(report.positions[0]?.poolAddress).toBe("JsonPool");

    const missing = runEval(["--db", path.join(tempRoot, "missing.db")]);
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toContain("database not found");

    const badArgs = runEval([]);
    expect(badArgs.exitCode).toBe(1);
    expect(badArgs.stderr).toContain("provide exactly one of --db");

    const badJsonPath = path.join(tempRoot, "bad.json");
    writeFileSync(badJsonPath, "{not json");
    const badJson = runEval(["--snapshots", badJsonPath]);
    expect(badJson.exitCode).toBe(1);
    expect(badJson.stderr).toContain("not valid JSON");
  });

  afterAll(() => {
    expect(tempRoot.startsWith(tmpdir())).toBe(true);
    rmSync(tempRoot, { recursive: true, force: true });
  });
});
