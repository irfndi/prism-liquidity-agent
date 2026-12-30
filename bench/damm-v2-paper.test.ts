import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  computeDammV2LpValueUsd,
  constantProductIlVsHodlPct,
  evaluateDammV2PaperCohort,
  renderDammV2CohortReport,
  type DammV2ClosedPaperPosition,
  type DammV2ExitReason,
  type DammV2GateRejectionCount,
  type DammV2GateRejectionReason,
  type DammV2OpenPaperPosition,
  type DammV2PaperConfig,
  type DammV2PaperPosition,
  type DammV2PoolSeries,
  type DammV2PoolSnapshot,
  type DammV2ProfitFactor,
  type DammV2PromotionCriterion,
  type DammV2PromotionCriterionName,
  type DammV2PromotionReadiness,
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

const DEFAULT_RESOLVED_CONFIG: DammV2PaperConfig = {
  portfolioUsd: 1_000,
  entrySizeUsd: 100,
  maxOpenPositions: 3,
  refreshIntervalMs: HOUR_MS,
  minTvlUsd: 20_000,
  minVolume24hUsd: 5_000,
  minFeeAprPct: 50,
  minPoolAgeHours: 1,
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
    snapshot(startSec + HOUR_SEC, { priceUsd: 25 }),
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
  it("reports exact IL-vs-HODL at 2x/0.5x and marks full-range LP on an unhedged USD basis", () => {
    const expectedIlPct = ((2 * Math.sqrt(2)) / 3 - 1) * 100;
    expect(expectedIlPct).toBeCloseTo(-5.71909584179365, 10);
    expect(constantProductIlVsHodlPct(2)).toBeCloseTo(-5.71909584179365, 10);
    expect(constantProductIlVsHodlPct(0.5)).toBeCloseTo(-5.71909584179365, 10);
    expect(constantProductIlVsHodlPct(1)).toBeCloseTo(0, 10);
    expect(constantProductIlVsHodlPct(0)).toBeNull();
    expect(constantProductIlVsHodlPct(Number.NaN)).toBeNull();
    expect(constantProductIlVsHodlPct(Number.POSITIVE_INFINITY)).toBeNull();

    const up = evaluateDammV2PaperCohort({
      pools: [
        series("PoolUp", [
          snapshot(T0_SEC, { priceUsd: 100 }),
          snapshot(T0_SEC + HOUR_SEC, { priceUsd: 200 }),
        ]),
      ],
      config: config(),
    });
    const down = evaluateDammV2PaperCohort({
      pools: [
        series("PoolDown", [
          snapshot(T0_SEC, { priceUsd: 100 }),
          snapshot(T0_SEC + HOUR_SEC, { priceUsd: 50 }),
        ]),
      ],
      config: config(),
    });

    const upPosition: DammV2PaperPosition | undefined = up.positions[0];
    const downPosition: DammV2PaperPosition | undefined = down.positions[0];
    expect(upPosition).toBeDefined();
    expect(downPosition).toBeDefined();
    if (upPosition === undefined || downPosition === undefined) return;
    expect(upPosition.status).toBe("closed");
    expect(downPosition.status).toBe("closed");
    if (upPosition.status !== "closed" || downPosition.status !== "closed") return;
    const upExit: DammV2ExitReason = "take-profit";
    const downExit: DammV2ExitReason = "stop-loss";
    expect(upPosition.exitReason).toBe(upExit);
    expect(downPosition.exitReason).toBe(downExit);

    const upMarkUsd = 100 * Math.sqrt(2);
    const downMarkUsd = 100 * Math.sqrt(0.5);
    expect(upPosition.depositedUsd).toBe(100);
    expect(upPosition.currentValueUsd).toBeCloseTo(upMarkUsd, 10);
    expect(downPosition.currentValueUsd).toBeCloseTo(downMarkUsd, 10);
    // Full-range USD mark is the unhedged constant-product value, not the IL ratio.
    expect(upPosition.currentValueUsd).toBeGreaterThan(upPosition.depositedUsd);
    expect(downPosition.currentValueUsd).toBeLessThan(downPosition.depositedUsd);
    expect(
      computeDammV2LpValueUsd({
        depositedUsd: 100,
        entryPriceUsd: 100,
        currentPriceUsd: 200,
        lowerPriceUsd: null,
        upperPriceUsd: null,
      }),
    ).toBeCloseTo(upMarkUsd, 10);

    // Exact USD PnL identity: mark - deposit + fees - entry/exit costs.
    const entryCost = 100 * 0.005 + 0.001;
    const upExitCost = upMarkUsd * 0.005 + 0.001;
    const downExitCost = downMarkUsd * 0.005 + 0.001;
    expect(upPosition.realizedPnlUsd).toBeCloseTo(upMarkUsd - 100 + 0 - entryCost - upExitCost, 10);
    expect(downPosition.realizedPnlUsd).toBeCloseTo(
      downMarkUsd - 100 + 0 - entryCost - downExitCost,
      10,
    );
    expect(up.closedCount).toBe(1);
    expect(up.openCount).toBe(0);
    expect(down.closedCount).toBe(1);
    expect(down.openCount).toBe(0);
  });

  it("values an unchanged price at exactly the deposit (zero IL)", () => {
    const report = evaluateDammV2PaperCohort({
      pools: [series("PoolFlat", [snapshot(T0_SEC), snapshot(T0_SEC + 25 * HOUR_SEC)])],
      config: config(),
    });
    const position = report.positions[0];
    expect(position).toBeDefined();
    if (position === undefined) return;
    expect(position.status).toBe("closed");
    if (position.status !== "closed") return;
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
    // At the upper bound the bounded LP is fully in quote, so its unhedged USD
    // upside is capped below a full-range LP that still holds token exposure.
    // Concentration raises fee share, not directional upside at the range edge.
    const fullRangeValue = 100 * Math.sqrt(1.1);
    expect(fullRangeValue).toBeCloseTo(104.88088481701516, 10);
    expect(position.currentValueUsd).toBeLessThan(fullRangeValue);
    expect(position.currentValueUsd).toBeGreaterThan(100);
  });

  it("fails closed on invalid LP valuation inputs while full-range bounds stay valid", () => {
    expect(
      computeDammV2LpValueUsd({
        depositedUsd: 100,
        entryPriceUsd: 100,
        currentPriceUsd: 200,
        lowerPriceUsd: null,
        upperPriceUsd: null,
      }),
    ).toBeCloseTo(100 * Math.sqrt(2), 10);
    expect(
      computeDammV2LpValueUsd({
        depositedUsd: 100,
        entryPriceUsd: 100,
        currentPriceUsd: 200,
        lowerPriceUsd: 90,
        upperPriceUsd: null,
      }),
    ).toBeNull();
    expect(
      computeDammV2LpValueUsd({
        depositedUsd: 100,
        entryPriceUsd: 100,
        currentPriceUsd: 200,
        lowerPriceUsd: 110,
        upperPriceUsd: 120,
      }),
    ).toBeNull();
    expect(
      computeDammV2LpValueUsd({
        depositedUsd: 0,
        entryPriceUsd: 100,
        currentPriceUsd: 200,
        lowerPriceUsd: null,
        upperPriceUsd: null,
      }),
    ).toBeNull();
    expect(
      computeDammV2LpValueUsd({
        depositedUsd: 100,
        entryPriceUsd: 100,
        currentPriceUsd: Number.NaN,
        lowerPriceUsd: null,
        upperPriceUsd: null,
      }),
    ).toBeNull();
  });

  it("converges bounded concentrated valuation monotonically to the full-range unhedged USD mark", () => {
    const depositedUsd = 100;
    const entryPriceUsd = 100;
    const scales = [2, 4, 10, 100, 1_000, 1_000_000];
    for (const priceRatio of [2, 0.5]) {
      const currentPriceUsd = entryPriceUsd * priceRatio;
      const fullRangeMark = depositedUsd * Math.sqrt(priceRatio);
      const marks = scales.map((scale) =>
        computeDammV2LpValueUsd({
          depositedUsd,
          entryPriceUsd,
          currentPriceUsd,
          lowerPriceUsd: entryPriceUsd / scale,
          upperPriceUsd: entryPriceUsd * scale,
        }),
      );
      for (const mark of marks) {
        expect(mark).not.toBeNull();
        if (mark === null) return;
        expect(mark).toBeLessThan(fullRangeMark);
      }
      for (let index = 1; index < marks.length; index += 1) {
        expect(marks[index] ?? 0).toBeGreaterThan(marks[index - 1] ?? 0);
      }
      expect(marks[marks.length - 1] ?? 0).toBeCloseTo(fullRangeMark, 1);
      expect(
        computeDammV2LpValueUsd({
          depositedUsd,
          entryPriceUsd,
          currentPriceUsd,
          lowerPriceUsd: null,
          upperPriceUsd: null,
        }),
      ).toBeCloseTo(fullRangeMark, 10);
    }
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
    expect(position.status).toBe("closed");
    if (position.status !== "closed") return;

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

  it("accrues zero fees when a bounded-range position is out of range", () => {
    const outOfRange = evaluateDammV2PaperCohort({
      pools: [
        series("PoolOor", [
          snapshot(T0_SEC, { priceUsd: 100, fees24hUsd: 0 }),
          snapshot(T0_SEC + HOUR_SEC, { priceUsd: 120, fees24hUsd: 960_000 }),
        ]),
      ],
      config: config({ rangeHalfWidthPct: 0.1, takeProfitPct: 1 }),
    });
    const oorPosition = outOfRange.positions[0];
    expect(oorPosition).toBeDefined();
    if (oorPosition === undefined) return;
    expect(oorPosition.status).toBe("open");
    expect(oorPosition.accruedFeesUsd).toBe(0);

    const inRange = evaluateDammV2PaperCohort({
      pools: [
        series("PoolInRange", [
          snapshot(T0_SEC, { priceUsd: 100, fees24hUsd: 0 }),
          snapshot(T0_SEC + HOUR_SEC, { priceUsd: 105, fees24hUsd: 960_000 }),
        ]),
      ],
      config: config({ rangeHalfWidthPct: 0.1, takeProfitPct: 1 }),
    });
    const inRangePosition = inRange.positions[0];
    expect(inRangePosition).toBeDefined();
    if (inRangePosition === undefined) return;
    expect(inRangePosition.status).toBe("open");
    // share = min((100 / 1_000_000) * 5, 1) = 0.0005; 1h pool fees = 40_000 -> 20.
    expect(inRangePosition.accruedFeesUsd).toBeCloseTo(20, 10);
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
      // Defensive overflow guard: finite positive price * (1 + halfWidth) can
      // still overflow to Infinity, which must reject rather than fabricate bounds.
      series("RejectRangeOverflow", [
        snapshot(T0_SEC, { ...validFields, priceUsd: Number.MAX_VALUE }),
      ]),
    ];

    const report = evaluateDammV2PaperCohort({
      pools,
      config: { ...base, rangeHalfWidthPct: 0.5 },
    });
    expect(report.closedCount).toBe(0);
    expect(report.openCount).toBe(0);
    const rejections: ReadonlyArray<DammV2GateRejectionCount> = report.gateRejections;
    const counts: ReadonlyMap<DammV2GateRejectionReason, number> = new Map(
      rejections.map((row) => [row.reason, row.count]),
    );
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

  it("throws RangeError on invalid config or promotion overrides instead of substituting defaults", () => {
    const invalidConfigs: ReadonlyArray<[string, Partial<DammV2PaperConfig>]> = [
      ["portfolioUsd", { portfolioUsd: Number.NaN }],
      ["portfolioUsd", { portfolioUsd: Number.POSITIVE_INFINITY }],
      ["portfolioUsd", { portfolioUsd: -1 }],
      ["portfolioUsd", { portfolioUsd: 0 }],
      ["entrySizeUsd", { entrySizeUsd: 0 }],
      ["entrySizeUsd", { entrySizeUsd: -5 }],
      ["entrySizeUsd", { entrySizeUsd: Number.NaN }],
      ["maxOpenPositions", { maxOpenPositions: 0 }],
      ["maxOpenPositions", { maxOpenPositions: 1.5 }],
      ["refreshIntervalMs", { refreshIntervalMs: 0 }],
      ["minTvlUsd", { minTvlUsd: -1 }],
      ["minVolume24hUsd", { minVolume24hUsd: Number.NaN }],
      ["minFeeAprPct", { minFeeAprPct: -0.1 }],
      ["minPoolAgeHours", { minPoolAgeHours: 10, maxPoolAgeHours: 5 }],
      ["maxPoolAgeHours", { maxPoolAgeHours: 0 }],
      ["takeProfitPct", { takeProfitPct: -1 }],
      ["stopLossPct", { stopLossPct: Number.POSITIVE_INFINITY }],
      ["maxHoldMs", { maxHoldMs: -1 }],
      ["feeDecayExitRatio", { feeDecayExitRatio: -1 }],
      ["feeDecayMinHoldMs", { feeDecayMinHoldMs: Number.NaN }],
      ["entrySwapCostPct", { entrySwapCostPct: -0.01 }],
      ["exitSwapCostPct", { exitSwapCostPct: Number.POSITIVE_INFINITY }],
      ["txCostUsd", { txCostUsd: -0.001 }],
      ["rangeHalfWidthPct", { rangeHalfWidthPct: 0 }],
      ["rangeHalfWidthPct", { rangeHalfWidthPct: 1 }],
      ["rangeHalfWidthPct", { rangeHalfWidthPct: 1.5 }],
      ["rangeHalfWidthPct", { rangeHalfWidthPct: Number.NaN }],
      ["rangeConcentrationCap", { rangeConcentrationCap: 0.5 }],
      ["rangeConcentrationCap", { rangeConcentrationCap: Number.NaN }],
    ];
    for (const [field, overrides] of invalidConfigs) {
      expect(() => evaluateDammV2PaperCohort({ pools: [], config: overrides })).toThrow(RangeError);
      expect(() => evaluateDammV2PaperCohort({ pools: [], config: overrides })).toThrow(
        new RegExp(field),
      );
    }

    const invalidPromotion: ReadonlyArray<[string, Partial<DammV2PromotionThresholds>]> = [
      ["minClosedCount", { minClosedCount: -1 }],
      ["minClosedCount", { minClosedCount: 1.5 }],
      ["minProfitFactor", { minProfitFactor: -0.1 }],
      ["minProfitFactor", { minProfitFactor: Number.NaN }],
      ["minProfitFactor", { minProfitFactor: Number.POSITIVE_INFINITY }],
      ["minNetPnlUsd", { minNetPnlUsd: Number.NaN }],
      ["maxDrawdownPct", { maxDrawdownPct: -1 }],
      ["maxUnpricedSkipped", { maxUnpricedSkipped: -1 }],
      ["maxUnpricedSkipped", { maxUnpricedSkipped: 0.5 }],
    ];
    for (const [field, overrides] of invalidPromotion) {
      expect(() => evaluateDammV2PaperCohort({ pools: [], promotion: overrides })).toThrow(
        RangeError,
      );
      expect(() => evaluateDammV2PaperCohort({ pools: [], promotion: overrides })).toThrow(
        new RegExp(field),
      );
    }
  });

  it("counts entry cost against available cash for capacity", () => {
    const report = evaluateDammV2PaperCohort({
      pools: [series("PoolCapacity", [snapshot(T0_SEC)])],
      config: config({
        portfolioUsd: 100,
        entrySizeUsd: 100,
        entrySwapCostPct: 0.005,
        txCostUsd: 0.001,
      }),
    });
    expect(report.openCount).toBe(0);
    expect(report.closedCount).toBe(0);
    expect(report.gateRejections).toEqual([{ reason: "capacity", count: 1 }]);
  });

  it("includes already-open positions' entry costs in committed cash capacity", () => {
    const twoPools = [
      series("PoolCapacityA", [
        snapshot(T0_SEC, { fees24hUsd: 0 }),
        snapshot(T0_SEC + HOUR_SEC, { fees24hUsd: 0 }),
      ]),
      series("PoolCapacityB", [snapshot(T0_SEC, { fees24hUsd: 0 })]),
    ];
    const exact = evaluateDammV2PaperCohort({
      pools: twoPools,
      config: config({
        portfolioUsd: 201,
        entrySizeUsd: 100,
        maxOpenPositions: 2,
        entrySwapCostPct: 0,
        txCostUsd: 0.5,
      }),
    });
    // First entry commits 100 deposit + 0.5 entry cost = 100.5; remaining 100.5 covers a second.
    expect(exact.openCount).toBe(2);
    expect(exact.gateRejections).toEqual([]);

    const short = evaluateDammV2PaperCohort({
      pools: twoPools,
      config: config({
        portfolioUsd: 200.75,
        entrySizeUsd: 100,
        maxOpenPositions: 2,
        entrySwapCostPct: 0,
        txCostUsd: 0.5,
      }),
    });
    // Remaining cash is 100.25 < 100 + 0.5, so the second entry is rejected.
    expect(short.openCount).toBe(1);
    expect(short.gateRejections).toEqual([{ reason: "capacity", count: 1 }]);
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
    const unmetCriteria: ReadonlyArray<DammV2PromotionCriterionName> =
      report.promotionReadiness.unmetCriteria;
    expect(unmetCriteria).toEqual([
      "closedCount",
      "netPnlUsd",
      "profitFactor",
      "maxDrawdownPct",
      "unpricedSkipped",
    ]);
  });

  it("rejects malformed snapshot timestamps and duplicate pool+timestamp pairs deterministically", () => {
    const report = evaluateDammV2PaperCohort({
      pools: [
        series("PoolDup", [
          snapshot(T0_SEC, { fees24hUsd: 0 }),
          snapshot(T0_SEC, { fees24hUsd: 0 }),
          snapshot(Number.NaN, { fees24hUsd: 0 }),
          snapshot(Number.MAX_VALUE, { fees24hUsd: 0 }),
          snapshot(T0_SEC + 25 * HOUR_SEC, { fees24hUsd: 0 }),
        ]),
      ],
      config: config(),
    });
    expect(report.invalidSnapshotsSkipped).toBe(2);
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
    expect(position.status).toBe("closed");
    if (position.status !== "closed") return;
    expect(position.exitReason).toBe("stop-loss");
    expect(position.closedAtMs).toBe(T0_MS + HOUR_MS);
    expect(position.realizedPnlUsd).toBeLessThan(0);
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
    expect(position.status).toBe("closed");
    if (position.status !== "closed") return;
    // 15 USD accrued clears the 10 USD take-profit target after entry cost.
    expect(position.exitReason).toBe("take-profit");
    expect(position.realizedPnlUsd).toBeGreaterThan(0);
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
    expect(position.status).toBe("closed");
    if (position.status !== "closed") return;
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
    expect(position.status).toBe("closed");
    if (position.status !== "closed") return;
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
    const closed = report.positions.find(
      (position): position is DammV2ClosedPaperPosition => position.status === "closed",
    );
    const open = report.positions.find(
      (position): position is DammV2OpenPaperPosition => position.status === "open",
    );
    expect(closed).toBeDefined();
    expect(open).toBeDefined();
    if (closed === undefined || open === undefined) return;

    expect(report.netPnlUsd).toBeCloseTo(closed.realizedPnlUsd, 10);
    expect(report.wins + report.losses + report.flatCount).toBe(report.closedCount);
    expect(report.openDepositedUsd).toBe(100);
    expect(report.openValueUsd).toBeCloseTo(100, 10);
    expect(report.openFeesUsd).toBe(0);
    expect(report.openUnrealizedPnlUsd).toBeCloseTo(-0.501, 10);
    expect(open.realizedPnlUsd).toBeNull();
    expect(open.unrealizedPnlUsd).toBeCloseTo(-0.501, 10);
    expect(open.exitCostUsd).toBe(0);
    expect(open.closedAtMs).toBeNull();
    expect(open.exitReason).toBeNull();
    expect(closed.unrealizedPnlUsd).toBeNull();
    expect(closed.realizedPnlUsd).toBeCloseTo(-1.002, 10);
    expect(closed.closedAtMs).toBe(T0_MS + 25 * HOUR_MS);
    expect(closed.exitReason).toBe("max-hold");
    expect(closed.exitCostUsd).toBeGreaterThan(0);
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
    const unmetCriteria: ReadonlyArray<DammV2PromotionCriterionName> =
      report.promotionReadiness.unmetCriteria;
    expect(unmetCriteria).toEqual(["closedCount"]);
  });

  it("fails closed with 20 negative-EV closed trades", () => {
    const pools = Array.from({ length: 20 }, (_, index) =>
      lossSeries(`LossPool${String(index)}`, T0_SEC),
    );
    const report = evaluateDammV2PaperCohort({
      pools,
      config: config({ maxOpenPositions: 30, portfolioUsd: 4_000 }),
    });
    expect(report.closedCount).toBe(20);
    expect(report.netPnlUsd).toBeLessThan(0);
    expect(report.profitFactor).toBe(0);
    expect(report.profitFactorState).toEqual({ kind: "ratio", value: 0 });
    expect(report.maxDrawdownPct ?? 0).toBeGreaterThan(20);
    expect(report.promotionReadiness.ready).toBe(false);
    const unmetCriteria: ReadonlyArray<DammV2PromotionCriterionName> =
      report.promotionReadiness.unmetCriteria;
    expect(unmetCriteria).toEqual(["netPnlUsd", "profitFactor", "maxDrawdownPct"]);
  });

  it("computes maxDrawdownPct against portfolio equity across repeated sequential losses", () => {
    const pools = Array.from({ length: 20 }, (_, index) => {
      const startSec = T0_SEC + index * 30 * HOUR_SEC;
      return series(`DrawdownPool${String(index)}`, [
        snapshot(startSec, { priceUsd: 100, fees24hUsd: 0 }),
        snapshot(startSec + 25 * HOUR_SEC, { priceUsd: 80, fees24hUsd: 0 }),
      ]);
    });
    const report = evaluateDammV2PaperCohort({
      pools,
      config: config({ portfolioUsd: 1_000, entrySizeUsd: 100, maxOpenPositions: 1 }),
      promotion: PROMOTION_THRESHOLDS,
    });
    expect(report.closedCount).toBe(20);
    expect(report.netPnlUsd).toBeLessThan(-200);
    expect(report.maxDrawdownUsd).toBeCloseTo(-report.netPnlUsd, 10);
    expect(report.maxDrawdownPct).toBeCloseTo((Math.abs(report.netPnlUsd) / 1_000) * 100, 10);
    expect(report.maxDrawdownPct ?? 0).toBeGreaterThan(20);
    const unmetCriteria: ReadonlyArray<DammV2PromotionCriterionName> =
      report.promotionReadiness.unmetCriteria;
    expect(unmetCriteria).toEqual(["netPnlUsd", "profitFactor", "maxDrawdownPct"]);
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
    const profitFactorState: DammV2ProfitFactor = report.profitFactorState;
    expect(profitFactorState.kind).toBe("ratio");
    if (profitFactorState.kind === "ratio") {
      expect(profitFactorState.value).toBe(report.profitFactor);
    }
    expect(report.maxDrawdownPct).not.toBeNull();
    expect(report.maxDrawdownPct ?? 100).toBeLessThanOrEqual(20);
    expect(report.unpricedSkipped).toBe(0);
    const readiness: DammV2PromotionReadiness = report.promotionReadiness;
    const criteria: ReadonlyArray<DammV2PromotionCriterion> = readiness.criteria;
    const unmetCriteria: ReadonlyArray<DammV2PromotionCriterionName> = readiness.unmetCriteria;
    expect(unmetCriteria).toEqual([]);
    expect(readiness.ready).toBe(true);
    expect(criteria.every((criterion) => criterion.pass)).toBe(true);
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
    expect(text).toContain("warnings:");
    expect(text).toContain("gateRejections:");
    expect(text).toBe(renderDammV2CohortReport(report));
  });
});

describe("report auditability and profit-factor state", () => {
  it("exposes the resolved simulation config and carries warnings verbatim", () => {
    const report = evaluateDammV2PaperCohort({
      pools: [],
      config: { portfolioUsd: 2_500, maxOpenPositions: 5 },
    });
    expect(report.config).toEqual({
      ...DEFAULT_RESOLVED_CONFIG,
      portfolioUsd: 2_500,
      maxOpenPositions: 5,
    });
    expect(report.warnings).toEqual([]);

    const warned = evaluateDammV2PaperCohort({
      pools: [],
      warnings: ["static dex_liquidity_usd look-ahead caveat"],
    });
    expect(warned.warnings).toEqual(["static dex_liquidity_usd look-ahead caveat"]);
    const text = renderDammV2CohortReport(warned);
    expect(text).toContain("warnings:");
    expect(text).toContain("  - static dex_liquidity_usd look-ahead caveat");
  });

  it("reports profitFactorState none when no trades closed", () => {
    const report = evaluateDammV2PaperCohort({ pools: [] });
    expect(report.closedCount).toBe(0);
    expect(report.profitFactor).toBeNull();
    expect(report.profitFactorUnbounded).toBe(false);
    const state: DammV2ProfitFactor = report.profitFactorState;
    expect(state).toEqual({ kind: "none" });
    expect(report.profitFactor === null).toBe(state.kind !== "ratio");
  });

  it("reports profitFactorState unbounded when wins have zero gross losses", () => {
    const report = evaluateDammV2PaperCohort({
      pools: [winSeries("UnboundedPool", T0_SEC, 960_000)],
      config: config(),
    });
    expect(report.closedCount).toBe(1);
    expect(report.wins).toBe(1);
    expect(report.losses).toBe(0);
    expect(report.profitFactor).toBeNull();
    expect(report.profitFactorUnbounded).toBe(true);
    const state: DammV2ProfitFactor = report.profitFactorState;
    expect(state).toEqual({ kind: "unbounded" });
    expect(report.profitFactor === null).toBe(state.kind !== "ratio");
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
        [T0_SEC + HOUR_SEC, 100, 10_000],
        [T0_SEC + 25 * HOUR_SEC, 100, 10_000],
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
      readonly config: DammV2PaperConfig;
      readonly warnings: ReadonlyArray<string>;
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
    expect(report.config).toEqual(DEFAULT_RESOLVED_CONFIG);
    expect(report.warnings).toHaveLength(1);
    expect(report.warnings[0]).toContain("dex_liquidity_usd");
    expect(report.warnings[0]).toContain("look-ahead bias");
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
    expect(textRun.stdout).toContain("warnings:");
    expect(textRun.stdout).toContain("look-ahead bias");
  });

  function seedSinglePoolDb(
    dbPath: string,
    options: {
      readonly feeRatePpm?: number | null;
      readonly volumes: ReadonlyArray<number>;
      readonly geckoVolume24hUsd?: number;
    },
  ): void {
    const db = new Database(dbPath, { create: true, readwrite: true });
    try {
      initializeDatabase(db);
      db.exec("ALTER TABLE pools ADD COLUMN fee_rate_ppm INTEGER;");
      upsertDiscoveredPools(
        db,
        [
          {
            address: "DammEvalPool111",
            name: "TEST / SOL",
            createdAtMs: CREATED_MS,
            token0Mint: null,
            token1Mint: null,
            geckoReserveUsd: null,
            geckoVolume24hUsd: options.geckoVolume24hUsd ?? 10_000,
          },
        ],
        T0_MS,
      );
      db.query(
        "UPDATE pools SET dex_liquidity_usd = 50_000, gecko_volume24h_usd = ?, fee_rate_ppm = ? WHERE address = ?",
      ).run(options.geckoVolume24hUsd ?? 10_000, options.feeRatePpm ?? null, "DammEvalPool111");
      const insert = db.query(
        "INSERT INTO bars (pool, ts_sec, open, high, low, close, volume_usd) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      options.volumes.forEach((volume, index) => {
        const tsSec = T0_SEC + index * HOUR_SEC;
        insert.run("DammEvalPool111", tsSec, 100, 100, 100, 100, volume);
      });
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } finally {
      db.close();
    }
  }

  it("rejects a database missing required recorder columns with a clear error", () => {
    const dbPath = path.join(tempRoot, "missing-columns.db");
    const db = new Database(dbPath, { create: true, readwrite: true });
    try {
      db.exec(`
        CREATE TABLE pools (address TEXT PRIMARY KEY, created_at_ms INTEGER);
        CREATE TABLE bars (pool TEXT, ts_sec INTEGER, volume_usd REAL);
      `);
    } finally {
      db.close();
    }
    const run = runEval(["--db", dbPath]);
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("missing columns");
    expect(run.stderr).toContain("pools.dex_liquidity_usd");
    expect(run.stderr).toContain("bars.close");
  });

  it("rejects negative bar volume and never falls back to static Gecko volume", () => {
    const dbPath = path.join(tempRoot, "negative-volume.db");
    seedSinglePoolDb(dbPath, {
      feeRatePpm: 25_000,
      volumes: [-10_000, 10_000],
      geckoVolume24hUsd: 10_000,
    });
    const run = runEval(["--db", dbPath, "--json"]);
    expect(run.exitCode, run.stderr).toBe(0);
    // SAFETY: the CLI emitted JSON for the DammV2PaperCohortReport shape asserted below.
    const report = JSON.parse(run.stdout) as {
      readonly closedCount: number;
      readonly openCount: number;
      readonly gateRejections: ReadonlyArray<{ readonly reason: string; readonly count: number }>;
    };
    expect(report.closedCount).toBe(0);
    expect(report.openCount).toBe(0);
    expect(report.gateRejections).toEqual([{ reason: "volume-unknown", count: 2 }]);
  });

  it("validates fee_rate_ppm as finite in [0, 1_000_000] before applying it to bar volume", () => {
    for (const [label, feeRatePpm] of [
      ["negative", -1],
      ["above-one-million", 1_000_001],
    ] as const) {
      const dbPath = path.join(tempRoot, `bad-fee-rate-${label}.db`);
      seedSinglePoolDb(dbPath, { feeRatePpm, volumes: [10_000] });
      const run = runEval(["--db", dbPath, "--json"]);
      expect(run.exitCode, run.stderr).toBe(0);
      // SAFETY: the CLI emitted JSON for the DammV2PaperCohortReport shape asserted below.
      const report = JSON.parse(run.stdout) as {
        readonly gateRejections: ReadonlyArray<{ readonly reason: string; readonly count: number }>;
      };
      expect(report.gateRejections).toEqual([{ reason: "fees-unknown", count: 1 }]);
    }

    const validPath = path.join(tempRoot, "valid-fee-rate.db");
    seedSinglePoolDb(validPath, { feeRatePpm: 25_000, volumes: [10_000] });
    const validRun = runEval(["--db", validPath, "--json"]);
    expect(validRun.exitCode, validRun.stderr).toBe(0);
    // SAFETY: the CLI emitted JSON for the DammV2PaperCohortReport shape asserted below.
    const validReport = JSON.parse(validRun.stdout) as {
      readonly openCount: number;
      readonly positions: ReadonlyArray<{ readonly entryFeeAprPct: number }>;
    };
    expect(validReport.openCount).toBe(1);
    // 10_000 volume * 25_000 ppm = 250 fees/24h; 250 * 365 * 100 / 50_000 = 182.5% APR.
    expect(validReport.positions[0]?.entryFeeAprPct).toBeCloseTo(182.5, 10);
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
      readonly config: DammV2PaperConfig;
      readonly warnings: ReadonlyArray<string>;
      readonly closedCount: number;
      readonly positions: ReadonlyArray<{ readonly poolAddress: string }>;
    };
    expect(report.config).toEqual(DEFAULT_RESOLVED_CONFIG);
    expect(report.warnings).toEqual([]);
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

    const badSchemaPath = path.join(tempRoot, "bad-schema.json");
    writeFileSync(badSchemaPath, JSON.stringify({ pools: [{ poolAddress: 42, snapshots: [] }] }));
    const badSchema = runEval(["--snapshots", badSchemaPath]);
    expect(badSchema.exitCode).toBe(1);
    expect(badSchema.stderr).toContain("failed schema validation");
    expect(badSchema.stderr).not.toContain("not valid JSON");

    const arrayPath = path.join(tempRoot, "array-snapshots.json");
    writeFileSync(
      arrayPath,
      JSON.stringify([
        series("ArrayJsonPool", [
          snapshot(T0_SEC, { fees24hUsd: 96_000 }),
          snapshot(T0_SEC + 25 * HOUR_SEC, { fees24hUsd: 96_000 }),
        ]),
      ]),
    );
    const arrayRun = runEval(["--snapshots", arrayPath, "--json"]);
    expect(arrayRun.exitCode, arrayRun.stderr).toBe(0);
    // SAFETY: the CLI emitted JSON for the DammV2PaperCohortReport shape asserted below.
    const arrayReport = JSON.parse(arrayRun.stdout) as {
      readonly closedCount: number;
      readonly positions: ReadonlyArray<{ readonly poolAddress: string }>;
    };
    expect(arrayReport.closedCount).toBe(1);
    expect(arrayReport.positions[0]?.poolAddress).toBe("ArrayJsonPool");
  });

  afterAll(() => {
    expect(tempRoot.startsWith(tmpdir())).toBe(true);
    rmSync(tempRoot, { recursive: true, force: true });
  });
});
