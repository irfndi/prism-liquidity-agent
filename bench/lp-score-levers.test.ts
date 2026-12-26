import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { buildReportAnalytics } from "../engine/report-analytics.js";
import { validateCliEnvelope } from "../engine/harness-contracts.js";
import {
  LP_SCORE_CURVES,
  capitalEfficiencyLeverSensitivity,
  consistencyLeverSensitivity,
  feeEfficiencyLeverSensitivity,
  lossControlLeverSensitivity,
  profitLeverSensitivity,
  requiredCapitalEfficiencyForScore,
  requiredConsistencyRawForScore,
  requiredDepthForScore,
  requiredFeeBurdenRatioForScore,
  requiredProfitForScore,
} from "../engine/lp-score-curves.js";
import { buildLpScoreLevers } from "../engine/lp-score-levers.js";
import type { LpScoreDimensions, LpScoreResult } from "../engine/lp-score-types.js";
import { makePosition } from "./helpers.js";

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);

function makeResult(overrides: Partial<LpScoreResult> = {}): LpScoreResult {
  const dimensions: LpScoreDimensions = {
    profitEarned: 33.64,
    capitalEfficiency: 100,
    feeEfficiency: 0,
    consistency: 83.33,
    lossControl: 82.85,
    ...overrides.dimensions,
  };
  return {
    modelVersion: "prism-lp-diagnostic-v2",
    official: false,
    status: "provisional",
    scope: "closed-only",
    currency: "usd",
    fromMs: NOW - 30 * 86_400_000,
    toMs: NOW,
    score: 55.02,
    dimensions,
    metrics: {
      netPnl: -12.79,
      grossProfit: 41,
      grossLoss: 53.8,
      profitFactor: 0.76,
      totalDeposits: 5_000,
      capitalAtWorkUsd: 19.2,
      capitalEfficiencyReturnPct: 213.47,
      capitalEfficiencyDepositReturnPct: 1.16,
      returnOnCapitalPct: -0.26,
      winRatePct: 52.86,
      fees: 47.02,
      rewards: 0,
      liquidityPnl: -59.81,
      retainedFeePct: 0,
      feeShareOfProfit: null,
      profitSource: "mixed",
      worstLossPctOfCapital: 0.18,
      maxDrawdownPctOfCapital: 0.31,
    },
    coverage: {
      closedInPeriod: 124,
      scored: 105,
      excludedDust: 1,
      excludedIncomplete: 6,
      excludedOpen: 0,
      includedOpen: 0,
      excludedOutsidePeriod: 158,
      excludedRentUnaccounted: 0,
      excludedQuarantined: 12,
      quarantinedByReason: {
        tx_history_backfill: 0,
        empty_reap: 0,
        zero_fill_unverified: 0,
        zero_deposit: 12,
      },
      coverageComplete: true,
      incompleteSharePct: 5.4,
    },
    evidence: {
      activeWeeks: 8,
      requiredWeeks: 4,
      factor: 1,
      level: "full",
      qualifyingProfitThreshold: 100,
      qualifyingProfitMet: false,
    },
    ...overrides,
  };
}

function finiteDifference(fn: (x: number) => number, at: number, step = 1e-4): number {
  return (fn(at + step) - fn(at - step)) / (2 * step);
}

describe("lp score lever sensitivity (exact derivatives of the v2 curves)", () => {
  it("profit sensitivity matches the profit curve's derivative times the weight", () => {
    const score = LP_SCORE_CURVES.profit(41, "usd");
    const numeric = finiteDifference((gross) => LP_SCORE_CURVES.profit(gross, "usd"), 41);
    const sensitivity = profitLeverSensitivity(score, "usd");
    expect(sensitivity).not.toBeNull();
    expect(sensitivity!).toBeCloseTo(LP_SCORE_CURVES.weights.profitEarned * numeric, 3);
  });

  it("capital efficiency sensitivity matches its curve's derivative times the weight", () => {
    const score = LP_SCORE_CURVES.capitalEfficiency(6)!;
    const numeric = finiteDifference((pct) => LP_SCORE_CURVES.capitalEfficiency(pct)!, 6);
    const sensitivity = capitalEfficiencyLeverSensitivity(score);
    expect(sensitivity).not.toBeNull();
    expect(sensitivity!).toBeCloseTo(LP_SCORE_CURVES.weights.capitalEfficiency * numeric, 3);
  });

  it("fee efficiency sensitivity matches the exponential IL/fee burden curve", () => {
    // fees 100, IL -40 -> burden 0.4, score 100 e^(-0.65 * 0.4).
    const input = { fees: 100, rewards: 0, liquidityPnl: -40 };
    const score = LP_SCORE_CURVES.feeEfficiency(input);
    expect(LP_SCORE_CURVES.feeEfficiencyBurdenRatio(input)).toBeCloseTo(0.4, 6);
    expect(score).toBeCloseTo(100 * Math.exp(-LP_SCORE_CURVES.feeEfficiencyDecay * 0.4), 6);
    const sensitivity = feeEfficiencyLeverSensitivity(score);
    expect(sensitivity).not.toBeNull();
    expect(sensitivity!).toBeCloseTo(
      -LP_SCORE_CURVES.weights.feeEfficiency * LP_SCORE_CURVES.feeEfficiencyDecay * score,
      4,
    );
    // The same derivative expressed per liquidity dollar: dS/d(IL) = k*S/fees.
    const numeric = finiteDifference(
      (liquidityPnl) => LP_SCORE_CURVES.feeEfficiency({ ...input, liquidityPnl }),
      -40,
      1e-4,
    );
    expect(LP_SCORE_CURVES.weights.feeEfficiency * numeric).toBeCloseTo(
      -sensitivity! / input.fees,
      3,
    );
    // IL slightly above fees keeps partial credit instead of collapsing to 0.
    expect(
      LP_SCORE_CURVES.feeEfficiency({ fees: 36.45, rewards: 0, liquidityPnl: -36.94 }),
    ).toBeCloseTo(51.75, 1);
  });

  it("consistency sensitivity matches the concave curve at the inverted raw blend", () => {
    const raw = 0.5434;
    const score = LP_SCORE_CURVES.consistency(raw);
    const numeric = finiteDifference((value) => LP_SCORE_CURVES.consistency(value), raw, 1e-6);
    const sensitivity = consistencyLeverSensitivity(score);
    expect(sensitivity).not.toBeNull();
    expect(sensitivity!).toBeCloseTo(LP_SCORE_CURVES.weights.consistency * numeric, 1);
  });

  it("loss control sensitivity is negative and matches the decay curve", () => {
    const score = LP_SCORE_CURVES.lossControl(1.1);
    const numeric = finiteDifference((depth) => LP_SCORE_CURVES.lossControl(depth), 1.1);
    const sensitivity = lossControlLeverSensitivity(score);
    expect(sensitivity).not.toBeNull();
    expect(sensitivity!).toBeLessThan(0);
    expect(sensitivity!).toBeCloseTo(LP_SCORE_CURVES.weights.lossControl * numeric, 3);
  });

  it("reports no sensitivity where the curve or the input is unknown", () => {
    expect(profitLeverSensitivity(null, "usd")).toBeNull();
    expect(capitalEfficiencyLeverSensitivity(null)).toBeNull();
    expect(feeEfficiencyLeverSensitivity(0)).toBeNull();
    expect(feeEfficiencyLeverSensitivity(null)).toBeNull();
    expect(consistencyLeverSensitivity(0)).toBeNull();
    expect(lossControlLeverSensitivity(null)).toBeNull();
  });
});

describe("lp score lever inversions (curve inverted at the target score)", () => {
  it("round-trips every invertible curve", () => {
    expect(LP_SCORE_CURVES.profit(requiredProfitForScore(55, "usd")!, "usd")).toBeCloseTo(55, 4);
    expect(LP_SCORE_CURVES.capitalEfficiency(requiredCapitalEfficiencyForScore(60)!)!).toBeCloseTo(
      60,
      2,
    );
    const burden = requiredFeeBurdenRatioForScore(55)!;
    expect(
      LP_SCORE_CURVES.feeEfficiency({ fees: 100, rewards: 0, liquidityPnl: -burden * 100 }),
    ).toBeCloseTo(55, 2);
    expect(LP_SCORE_CURVES.consistency(requiredConsistencyRawForScore(76)!)).toBeCloseTo(76, 4);
    expect(LP_SCORE_CURVES.lossControl(requiredDepthForScore(73)!)).toBeCloseTo(73, 3);
  });

  it("returns null instead of a fabricated level at the curve's limits", () => {
    expect(requiredProfitForScore(100, "usd")).toBeNull();
    expect(requiredProfitForScore(null, "usd")).toBeNull();
    expect(requiredCapitalEfficiencyForScore(100)).toBeNull();
    expect(requiredFeeBurdenRatioForScore(0)).toBeNull();
    expect(requiredFeeBurdenRatioForScore(100)).toBeNull();
    expect(requiredConsistencyRawForScore(0)).toBeNull();
    expect(requiredDepthForScore(0)).toBeNull();
  });
});

describe("lp score lever report", () => {
  it("measures the gap against the external Fabriq snapshot, not Prism's own curve", () => {
    const report = buildLpScoreLevers(makeResult());
    expect(report.official).toBe(false);
    expect(report.gapBasis).toBe("external-fabriq-snapshot");
    expect(report.dimensions.map((entry) => entry.dimension)).toEqual([
      "feeEfficiency",
      "capitalEfficiency",
      "profitEarned",
      "lossControl",
      "consistency",
    ]);
    const capital = report.dimensions.find((entry) => entry.dimension === "capitalEfficiency")!;
    // Fabriq reports 8 while Prism's own curve saturates at 100; the gap must
    // follow Fabriq and the sensitivity must still see a live lever.
    expect(capital.prismScore).toBe(100);
    expect(capital.externalScore).toBe(8);
    expect(capital.gapPoints).toBe(79);
    expect(capital.weightedGapPoints).toBeCloseTo(15.8, 6);
    expect(capital.pointsPerDriverUnit).toBeGreaterThan(1);
  });

  it("ranks capital and fee efficiency first and labels every backlog item", () => {
    const report = buildLpScoreLevers(makeResult());
    // The measured dimension gap ranks first: capital (15.8) then fee (11.9),
    // with each dimension's own items grouped behind it.
    expect(report.backlog[0]!.dimension).toBe("capitalEfficiency");
    expect([...new Set(report.backlog.map((item) => item.dimension))].slice(0, 3)).toEqual([
      "capitalEfficiency",
      "feeEfficiency",
      "profitEarned",
    ]);
    const capitalBreaker = report.backlog.find((item) =>
      item.action.includes("consecutive-loss breaker"),
    )!;
    expect(capitalBreaker.expectedPoints).toBeCloseTo(15.8, 6);
    expect(report.backlog.map((item) => item.rank)).toEqual(
      report.backlog.map((_item, index) => index + 1),
    );
    for (const item of report.backlog) {
      expect(item.engineKnob.length).toBeGreaterThan(0);
      expect(item.assumption.length).toBeGreaterThan(0);
      expect(item.speculative).toBe(item.confidence === "speculative");
    }
    expect(report.backlog.some((item) => item.confidence === "measured")).toBe(true);
  });

  it("stays null-safe on an unmeasurable ledger", () => {
    const empty = makeResult({
      score: null,
      dimensions: {
        profitEarned: null,
        capitalEfficiency: null,
        feeEfficiency: null,
        consistency: null,
        lossControl: null,
      },
      metrics: {
        ...makeResult().metrics,
        netPnl: null,
        grossProfit: null,
        fees: null,
        rewards: null,
        liquidityPnl: null,
        retainedFeePct: null,
        capitalEfficiencyReturnPct: null,
        capitalEfficiencyDepositReturnPct: null,
        winRatePct: null,
        worstLossPctOfCapital: null,
        maxDrawdownPctOfCapital: null,
      },
    });
    const report = buildLpScoreLevers(empty);
    expect(report.dimensions).toHaveLength(5);
    for (const dimension of report.dimensions) {
      // Prism measured nothing, so no dimension may claim a Prism value; the
      // external snapshot still gives the curve a level to differentiate at.
      expect(dimension.prismScore).toBeNull();
      expect(dimension.externalScore).not.toBeNull();
    }
    const fee = report.dimensions.find((entry) => entry.dimension === "feeEfficiency")!;
    expect(fee.pointsPerDriverUnit).toBeNull();
    const profit = report.backlog.find((item) => item.dimension === "profitEarned")!;
    expect(profit.expectedPoints).toBeNull();
  });
});

describe("lp score levers in prism report", () => {
  it("is part of the report JSON, validates its envelope and renders in the human output", async () => {
    const report = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.savePosition(
            makePosition({
              positionId: "lever-close",
              positionPubKey: null,
              poolAddress: "PoolLever1111111111111111111111111111111111",
              depositedUsd: 50,
              currentValueUsd: 0,
              entryPriceUsd: 1,
              entrySolPriceUsd: 100,
              cumulativeFeesClaimedUsd: 1.5,
              timestamp: NOW - 6 * 3_600_000,
              closedAt: NOW - 3_600_000,
              realizedPnlUsd: -2,
              realizedPnlSol: -0.02,
            }),
          );
          return yield* buildReportAnalytics({ db, nowMs: NOW });
        }),
        DbLive(":memory:"),
      ),
    );

    const json = JSON.parse(JSON.stringify(report));
    expect(validateCliEnvelope("report", json).issues).toEqual([]);
    expect(json.lpScore.levers.usd.dimensions).toHaveLength(5);
    expect(json.lpScore.levers.usd.backlog.length).toBeGreaterThan(0);
    expect(report.lpScore.levers.usd.externalSnapshot.source).toContain("Fabriq");
    expect(report.lpScore.levers.usd.dimensions.some((dim) => dim.driver.key === "netPnl")).toBe(
      true,
    );
  });
});
