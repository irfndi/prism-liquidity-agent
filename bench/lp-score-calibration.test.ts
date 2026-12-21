/**
 * Issue #596: calibration fixtures and v2 LP-score diagnostic behavior.
 *
 * Pins (no network, no wallet addresses in fixtures):
 *  - partial-credit curves on net-negative months (gross-profit inputs),
 *    time-weighted capital at work, fee efficiency near break-even, concave
 *    consistency and snapshot-anchored loss control;
 *  - qualifying-profit evidence ($100 / 1 SOL) is diagnostic, never gating;
 *  - explicit active-position scope (closed-only default vs open-inclusive
 *    diagnostic option) and unavailable Fabriq policy coverage;
 *  - manual JSON/CSV Fabriq snapshot parsing, validation, comparison, and
 *    `prism report --fabriq-snapshot ... --lp-include-open` integration.
 */
import { describe, expect, it } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { Effect } from "effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { buildReportLpScore, type LpScoreInput, type LpScorePosition } from "../engine/lp-score.js";
import {
  attachLpScoreSnapshots,
  formatLpScoreSnapshotComparisons,
  parseFabriqSnapshots,
} from "../engine/lp-score-calibration.js";
import { validateCliEnvelope } from "../engine/harness-contracts.js";
import type { JsonValue } from "../engine/types.js";
import { asOwner, makePosition } from "./helpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const MONTH_START = Date.UTC(2026, 11, 1, 0, 0, 0);

const FABRIQ_USD_ANCHOR = {
  source: "fabriq-manual-2026-12-21",
  captured_at: "2026-12-21T10:00:00Z",
  period: { from: "2026-12-01", to: "2026-12-21", label: "this-month-utc" },
  currency: "usd",
  status: "ready",
  model_version: "lp-v9",
  score: 44,
  dimensions: {
    profit_earned: 1,
    capital_efficiency: 48,
    fee_efficiency: 49,
    consistency: 83,
    loss_control: 78,
  },
  coverage: {
    positions_scored: 24,
    excluded_incomplete: 0,
    excluded_unverifiable_quality: 0,
    excluded_ineligible: 3,
    excluded_dust: 2,
    excluded_empty: 0,
  },
  active_positions: {
    positions: 1,
    pools: 1,
    deposited_usd: 50.04,
    current_value_usd: 50.32,
    withdrawn_usd: 0,
    claimed_fees_usd: 0,
    pending_fees_usd: 0,
  },
  notes: "sanitized manual snapshot fixture (no wallet address)",
} as const;

function lpPosition(
  overrides: Partial<LpScorePosition> & { readonly closedAt?: number | null } = {},
): LpScorePosition {
  return {
    positionId: overrides.positionId ?? "pos",
    poolAddress: overrides.poolAddress ?? "PoolA",
    depositedUsd: overrides.depositedUsd === undefined ? 100 : overrides.depositedUsd,
    cumulativeFeesClaimedUsd: overrides.cumulativeFeesClaimedUsd ?? 0,
    cumulativeRewardsClaimedUsd: overrides.cumulativeRewardsClaimedUsd ?? 0,
    cumulativeFeesClaimedSol: overrides.cumulativeFeesClaimedSol,
    cumulativeRewardsClaimedSol: overrides.cumulativeRewardsClaimedSol,
    closedAt: overrides.closedAt === undefined ? NOW - 3_600_000 : overrides.closedAt,
    paperExitedAt: overrides.paperExitedAt,
    realizedPnlUsd: overrides.realizedPnlUsd === undefined ? 0 : overrides.realizedPnlUsd,
    realizedPnlSol: overrides.realizedPnlSol,
    entrySolPriceUsd: overrides.entrySolPriceUsd === undefined ? 100 : overrides.entrySolPriceUsd,
    positionPubKey: overrides.positionPubKey,
    entryOverheadUsd: overrides.entryOverheadUsd,
    openedAtMs: overrides.openedAtMs,
    timestamp: overrides.timestamp,
    currentValueUsd: overrides.currentValueUsd,
  };
}

function computeLpScore(input: LpScoreInput, nowMs = NOW) {
  const block = buildReportLpScore(input.positions, nowMs, input.openPositions, {
    includeOpenPositions: input.includeOpenPositions === true,
  });
  return input.currency === "sol" ? block.sol : block.usd;
}

function baseInput(overrides: Partial<LpScoreInput> = {}): LpScoreInput {
  return {
    positions: [],
    currency: "usd",
    fromMs: MONTH_START,
    toMs: NOW,
    ...overrides,
  };
}

function rowsFor(overrides: Partial<LpScorePosition> = {}): ReadonlyArray<LpScorePosition> {
  return [1, 2, 3].map((day) =>
    lpPosition({
      ...overrides,
      positionId: `fee-${day}`,
      poolAddress: `Pool${day}`,
      closedAt: Date.UTC(2026, 11, day, 12, 0, 0),
    }),
  );
}

describe("LP score v2 calibration", () => {
  it("gives partial credit on a net-negative month using gross profit and capital at work", () => {
    const positions = [
      lpPosition({
        positionId: "win",
        closedAt: Date.UTC(2026, 11, 5, 12, 0, 0),
        depositedUsd: 100,
        realizedPnlUsd: 5,
        realizedPnlSol: 0.05,
      }),
      lpPosition({
        positionId: "loss",
        closedAt: Date.UTC(2026, 11, 6, 12, 0, 0),
        depositedUsd: 100,
        realizedPnlUsd: -12,
        realizedPnlSol: -0.12,
      }),
    ];
    const usd = computeLpScore(baseInput({ positions }));
    expect(usd.status).toBe("provisional");
    expect(usd.metrics.netPnl).toBeCloseTo(-7);
    expect(usd.metrics.grossProfit).toBeCloseTo(5);
    expect(usd.metrics.grossLoss).toBeCloseTo(12);
    expect(usd.metrics.capitalAtWorkUsd).toBeCloseTo(200);
    expect(usd.metrics.capitalEfficiencyReturnPct).toBeCloseTo(2.5);
    expect(usd.metrics.returnOnCapitalPct).toBeCloseTo(-3.5);
    // Positive gross profit keeps profit/capital credit despite net loss.
    expect(usd.dimensions.profitEarned).toBeCloseTo(100 * (1 - Math.exp(-5 / 100)), 1);
    expect(usd.dimensions.capitalEfficiency).toBeCloseTo(100 * (1 - Math.exp(-2.5 / 10)), 1);
    expect(usd.dimensions.feeEfficiency).toBe(0);
    expect(usd.dimensions.consistency).toBeCloseTo(100 * Math.pow(0.3, 0.45), 1);
    expect(usd.dimensions.lossControl).toBeCloseTo(100 * Math.exp(-6 / 3.5), 1);
    expect(usd.evidence.qualifyingProfitThreshold).toBe(100);
    expect(usd.evidence.qualifyingProfitMet).toBe(false);
  });

  it("divides capital efficiency by time-weighted average capital at work with legacy fallback", () => {
    const nowMs = Date.UTC(2026, 11, 11, 0, 0, 0);
    const openedAtMs = Date.UTC(2026, 11, 6, 0, 0, 0);
    const closedAt = nowMs;
    const row = (extra: Partial<LpScorePosition>) =>
      buildReportLpScore(
        [
          lpPosition({
            poolAddress: "PoolTwa",
            depositedUsd: 100,
            realizedPnlUsd: 10,
            realizedPnlSol: 0.1,
            closedAt,
            ...extra,
          }),
        ],
        nowMs,
      ).usd;

    // 5 of the 10-day window in capital at work => $50 average, 20% gross return.
    const weighted = row({ openedAtMs });
    expect(weighted.metrics.capitalAtWorkUsd).toBeCloseTo(50);
    expect(weighted.metrics.totalDeposits).toBeCloseTo(100);
    expect(weighted.metrics.capitalEfficiencyReturnPct).toBeCloseTo(20);
    expect(weighted.metrics.returnOnCapitalPct).toBeCloseTo(10);
    expect(weighted.dimensions.capitalEfficiency).toBeCloseTo(100 * (1 - Math.exp(-2)), 1);

    // PositionRecord.timestamp compatibility path yields the same denominator.
    const timestamped = row({ timestamp: openedAtMs });
    expect(timestamped.metrics.capitalAtWorkUsd).toBeCloseTo(50);

    // No open timestamp: conservative fallback to total deposits ($100, 10% return).
    const fallback = row({});
    expect(fallback.metrics.capitalAtWorkUsd).toBeCloseTo(100);
    expect(fallback.metrics.capitalEfficiencyReturnPct).toBeCloseTo(10);
    expect(fallback.dimensions.capitalEfficiency).toBeCloseTo(100 * (1 - Math.exp(-1)), 1);
  });

  it("scores fee efficiency as retained fees over fees plus positive non-fee profit", () => {
    const partial = computeLpScore(
      baseInput({
        positions: rowsFor({
          cumulativeFeesClaimedUsd: 10,
          realizedPnlUsd: 6,
          realizedPnlSol: 0.06,
        }),
      }),
    );
    // fees 30, net 18 => liquidity -12 => retained 18 / 30 = 60%.
    expect(partial.metrics.fees).toBeCloseTo(30);
    expect(partial.metrics.liquidityPnl).toBeCloseTo(-12);
    expect(partial.metrics.retainedFeePct).toBeCloseTo(60);
    expect(partial.dimensions.feeEfficiency).toBeCloseTo(60);
    expect(partial.metrics.profitSource).toBe("fees");

    const mixed = computeLpScore(
      baseInput({
        positions: rowsFor({
          cumulativeFeesClaimedUsd: 10,
          cumulativeRewardsClaimedUsd: 5,
          realizedPnlUsd: 12,
          realizedPnlSol: 0.12,
        }),
      }),
    );
    // fees 30, rewards 15, net 36 => liquidity -9 => retained 21 / 45 ≈ 46.67%.
    expect(mixed.metrics.liquidityPnl).toBeCloseTo(-9);
    expect(mixed.metrics.retainedFeePct).toBeCloseTo(70);
    expect(mixed.metrics.feeShareOfProfit).toBeCloseTo((30 / 36) * 100);
    expect(mixed.dimensions.feeEfficiency).toBeCloseTo((21 / 45) * 100, 1);
    expect(mixed.metrics.profitSource).toBe("fees");
  });

  it("uses the concave consistency curve and snapshot-anchored loss-control decay", () => {
    const consistencyAt = (overrides: Partial<LpScorePosition>) =>
      computeLpScore(
        baseInput({
          positions: [lpPosition({ poolAddress: "PoolCurve", ...overrides })],
        }),
      );

    const positive = consistencyAt({
      depositedUsd: 100,
      realizedPnlUsd: 0.5,
      realizedPnlSol: 0.005,
    });
    // Single winner: win rate 1, no evenness spread => raw 0.6.
    expect(positive.dimensions.consistency).toBeCloseTo(100 * Math.pow(0.6, 0.45), 1);
    expect(positive.dimensions.lossControl).toBe(100);

    const neutral = consistencyAt({
      depositedUsd: 100,
      realizedPnlUsd: 0,
      realizedPnlSol: 0,
    });
    // Neutral = half win credit => raw 0.3.
    expect(neutral.metrics.winRatePct).toBe(50);
    expect(neutral.dimensions.consistency).toBeCloseTo(100 * Math.pow(0.3, 0.45), 1);

    const depth35 = consistencyAt({
      depositedUsd: 100,
      realizedPnlUsd: -3.5,
      realizedPnlSol: -0.035,
    });
    expect(depth35.metrics.worstLossPctOfCapital).toBeCloseTo(3.5);
    expect(depth35.dimensions.lossControl).toBeCloseTo(100 * Math.exp(-1), 1);
    const depth1 = consistencyAt({
      depositedUsd: 100,
      realizedPnlUsd: -1,
      realizedPnlSol: -0.01,
    });
    expect(depth1.dimensions.lossControl).toBeCloseTo(100 * Math.exp(-1 / 3.5), 1);
    expect(depth1.dimensions.lossControl).toBeGreaterThan(depth35.dimensions.lossControl ?? 100);
  });

  it("reports the qualifying-profit target as diagnostic evidence only", () => {
    const usdRow = (pnl: number) =>
      computeLpScore(
        baseInput({
          positions: [
            lpPosition({
              depositedUsd: 500,
              realizedPnlUsd: pnl,
              realizedPnlSol: pnl / 100,
            }),
          ],
        }),
      );
    const usdMet = usdRow(100);
    expect(usdMet.evidence.qualifyingProfitThreshold).toBe(100);
    expect(usdMet.evidence.qualifyingProfitMet).toBe(true);
    expect(usdMet.status).toBe("provisional");
    expect(usdMet.score).not.toBeNull();
    expect(usdRow(99.99).evidence.qualifyingProfitMet).toBe(false);

    const solRow = (pnlSol: number) =>
      computeLpScore(
        baseInput({
          currency: "sol",
          positions: [
            lpPosition({
              depositedUsd: 100,
              entrySolPriceUsd: 100,
              realizedPnlUsd: pnlSol * 100,
              realizedPnlSol: pnlSol,
            }),
          ],
        }),
      );
    const solMet = solRow(1);
    expect(solMet.evidence.qualifyingProfitThreshold).toBe(1);
    expect(solMet.evidence.qualifyingProfitMet).toBe(true);
    expect(solRow(0.99).evidence.qualifyingProfitMet).toBe(false);

    const empty = computeLpScore(baseInput({ currency: "sol" }));
    expect(empty.evidence.qualifyingProfitThreshold).toBe(1);
    expect(empty.evidence.qualifyingProfitMet).toBe(false);
  });

  it("reports active scope separately and includes open positions only as an explicit diagnostic", () => {
    const closed = lpPosition({
      positionId: "closed",
      poolAddress: "PoolClosed",
      depositedUsd: 100,
      realizedPnlUsd: 10,
      realizedPnlSol: 0.1,
      cumulativeFeesClaimedUsd: 0,
      closedAt: NOW - 2 * 3_600_000,
    });
    const openA = lpPosition({
      positionId: "open-a",
      poolAddress: "PoolOpenA",
      depositedUsd: 50.04,
      currentValueUsd: 50.32,
      cumulativeFeesClaimedUsd: 1,
      cumulativeRewardsClaimedUsd: 0.5,
      cumulativeFeesClaimedSol: 0.01,
      cumulativeRewardsClaimedSol: 0.005,
      entrySolPriceUsd: 100,
      closedAt: null,
      realizedPnlUsd: 99,
      realizedPnlSol: 0.99,
    });
    const openB = lpPosition({
      positionId: "open-b",
      poolAddress: "PoolOpenB",
      depositedUsd: 100,
      currentValueUsd: 100,
      cumulativeFeesClaimedUsd: 1,
      cumulativeRewardsClaimedUsd: 0.5,
      entrySolPriceUsd: 50,
      closedAt: null,
      realizedPnlUsd: 0,
      realizedPnlSol: 0,
    });

    const closedOnly = buildReportLpScore([closed], NOW, [openA, openB]);
    expect(closedOnly.modelVersion).toBe("prism-lp-diagnostic-v2");
    expect(closedOnly.official).toBe(false);
    expect(closedOnly.sol.scope).toBe("closed-only");
    expect(closedOnly.usd.scope).toBe("closed-only");
    expect(closedOnly.sol.coverage.excludedOpen).toBe(2);
    expect(closedOnly.sol.coverage.includedOpen).toBe(0);
    expect(closedOnly.usd.metrics.netPnl).toBeCloseTo(10);
    expect(closedOnly.activeScope.includedInScore).toBe(false);
    expect(closedOnly.activeScope.positions).toBe(2);
    expect(closedOnly.activeScope.pools).toBe(2);
    expect(closedOnly.activeScope.depositedUsd).toBeCloseTo(150.04);
    expect(closedOnly.activeScope.currentValueUsd).toBeCloseTo(150.32);
    expect(closedOnly.activeScope.claimedFeesUsd).toBeCloseTo(2);
    expect(closedOnly.activeScope.claimedRewardsUsd).toBeCloseTo(1);
    expect(closedOnly.activeScope.unrealizedPnlUsd).toBeCloseTo(150.32 + 2 + 1 - 150.04);
    // SOL scope uses exact per-flow claims on openA and the documented entry
    // SOL price fallback on legacy openB.
    expect(closedOnly.activeScope.depositedSol).toBeCloseTo(50.04 / 100 + 100 / 50);
    expect(closedOnly.activeScope.currentValueSol).toBeCloseTo(50.32 / 100 + 100 / 50);
    expect(closedOnly.activeScope.claimedFeesSol).toBeCloseTo(0.01 + 1 / 50);
    expect(closedOnly.activeScope.claimedRewardsSol).toBeCloseTo(0.005 + 0.5 / 50);
    expect(closedOnly.activeScope.unrealizedPnlSol).toBeCloseTo(
      50.32 / 100 + 0.01 + 0.005 - 50.04 / 100 + (100 / 50 + 1 / 50 + 0.5 / 50 - 100 / 50),
      6,
    );
    expect(closedOnly.activeScope.note).toContain("excluded from the closed-only LP score");
    expect(closedOnly.policyCoverage).toEqual({
      estimated: false,
      status: "unavailable",
      rule: "one token Jupiter-verified and the other organic score > 30",
      excludedIneligible: null,
      excludedUnverifiableQuality: null,
      note: closedOnly.policyCoverage.note,
    });
    expect(closedOnly.policyCoverage.note).toContain("excluded_ineligible");
    expect(closedOnly.calibration.profile).toBe("fabriq-snapshot-2026-12-21");
    expect(closedOnly.calibration.confidence).toBe("heuristic");
    expect(closedOnly.calibration.official).toBe(false);
    expect(closedOnly.calibration.anchors.length).toBeGreaterThan(0);
    expect(closedOnly.calibration.anchors.join(" ")).toContain("score 44");
    expect(closedOnly.note).toContain("not an official Fabriq score");
    expect(closedOnly.note).toContain("Fabriq policy coverage is reported separately");

    const openInclusive = buildReportLpScore([closed], NOW, [openA, openB], {
      includeOpenPositions: true,
    });
    expect(openInclusive.sol.scope).toBe("closed-plus-open-diagnostic");
    expect(openInclusive.usd.scope).toBe("closed-plus-open-diagnostic");
    expect(openInclusive.usd.coverage.includedOpen).toBe(2);
    expect(openInclusive.usd.coverage.excludedOpen).toBe(0);
    expect(openInclusive.usd.coverage.closedInPeriod).toBe(1);
    expect(openInclusive.usd.metrics.netPnl).toBeCloseTo(10 + 1.78 + 1.5);
    expect(openInclusive.sol.metrics.netPnl).toBeCloseTo(0.1 + 0.0178 + 0.03);
    expect(openInclusive.activeScope.includedInScore).toBe(true);
    expect(openInclusive.activeScope.note).toContain("included in the open-inclusive diagnostic");

    // Missing current mark stays excluded from the open-inclusive diagnostic.
    const missingMark = lpPosition({
      positionId: "open-missing-mark",
      poolAddress: "PoolOpenC",
      depositedUsd: 100,
      currentValueUsd: null,
      closedAt: null,
      realizedPnlUsd: null,
      realizedPnlSol: null,
    });
    const openWithMissing = buildReportLpScore([closed], NOW, [openA, missingMark], {
      includeOpenPositions: true,
    });
    expect(openWithMissing.usd.coverage.includedOpen).toBe(1);
    expect(openWithMissing.usd.coverage.excludedOpen).toBe(1);

    const openOnly = buildReportLpScore([], NOW, [openA], { includeOpenPositions: true });
    expect(openOnly.usd.status).toBe("provisional");
    expect(openOnly.usd.score).not.toBeNull();
    expect(openOnly.usd.metrics.netPnl).toBeCloseTo(1.78);
  });
});

describe("Fabriq snapshot fixture import and comparison", () => {
  // oxlint-disable-next-line complexity -- assertion-heavy parses the sanitized anchor JSON test.
  it("parses the sanitized manual USD anchor JSON shape", () => {
    const snapshots = parseFabriqSnapshots(JSON.stringify(FABRIQ_USD_ANCHOR));
    expect(snapshots).toHaveLength(1);
    const snapshot = snapshots[0];
    expect(snapshot?.source).toBe("fabriq-manual-2026-12-21");
    expect(snapshot?.capturedAt).toBe("2026-12-21T10:00:00Z");
    expect(snapshot?.periodLabel).toBe("this-month-utc");
    expect(snapshot?.fromMs).toBe(Date.parse("2026-12-01T00:00:00.000Z"));
    expect(snapshot?.toMs).toBe(Date.parse("2026-12-21T23:59:59.999Z"));
    expect(snapshot?.currency).toBe("usd");
    expect(snapshot?.status).toBe("ready");
    expect(snapshot?.officialModelVersion).toBe("lp-v9");
    expect(snapshot?.officialScore).toBe(44);
    expect(snapshot?.dimensions).toEqual({
      profitEarned: 1,
      capitalEfficiency: 48,
      feeEfficiency: 49,
      consistency: 83,
      lossControl: 78,
    });
    expect(snapshot?.coverage).toEqual({
      positionsScored: 24,
      excludedIncomplete: 0,
      excludedUnverifiableQuality: 0,
      excludedIneligible: 3,
      excludedDust: 2,
      excludedEmpty: 0,
    });
    expect(snapshot?.activeSummary).toEqual({
      positions: 1,
      pools: 1,
      depositedUsd: 50.04,
      currentValueUsd: 50.32,
      withdrawnUsd: 0,
      claimedFeesUsd: 0,
      pendingFeesUsd: 0,
    });
    expect(snapshot?.notes).toContain("sanitized manual snapshot fixture");
  });

  // oxlint-disable-next-line complexity -- assertion-heavy parses JSON array/envelope variants test.
  it("parses JSON arrays, snapshots envelopes, nested/list dimensions, and API aliases", () => {
    const array = parseFabriqSnapshots(
      JSON.stringify([
        {
          currency: "usd",
          score: "40",
          capturedAt: 1766311200000,
          dimensions: {
            profit_earned: { score: 2, weight: 0.3 },
            capital_efficiency: { value: 30 },
            fee_efficiency: 20,
            consistency: 70,
            loss_control: 80,
          },
          coverage: { positions_scored: "12", excluded_ineligible: 2 },
          evidence: { active_weeks: 4, required_weeks: 4, factor: 1, level: "full" },
          profitability: {
            net_pnl: -5,
            gross_profit: 12,
            gross_loss: 17,
            profit_factor: 0.71,
          },
          fee_breakdown: {
            fees: 8,
            rewards: 1,
            liquidity_pnl: -14,
            retained_fee_pct: 60,
            profit_source: "fees",
          },
        },
      ]),
    );
    expect(array).toHaveLength(1);
    expect(array[0]?.officialScore).toBe(40);
    expect(array[0]?.capturedAt).toBe("1766311200000");
    expect(array[0]?.dimensions).toEqual({
      profitEarned: 2,
      capitalEfficiency: 30,
      feeEfficiency: 20,
      consistency: 70,
      lossControl: 80,
    });
    expect(array[0]?.coverage?.positionsScored).toBe(12);
    expect(array[0]?.coverage?.excludedIneligible).toBe(2);
    expect(array[0]?.coverage?.excludedDust).toBeNull();
    expect(array[0]?.evidence).toEqual({
      activeWeeks: 4,
      requiredWeeks: 4,
      factor: 1,
      level: "full",
    });
    expect(array[0]?.profitability).toEqual({
      netPnl: -5,
      grossProfit: 12,
      grossLoss: 17,
      profitFactor: 0.71,
    });
    expect(array[0]?.feeBreakdown).toEqual({
      fees: 8,
      rewards: 1,
      liquidityPnl: -14,
      retainedFeePct: 60,
      profitSource: "fees",
    });

    const envelope = parseFabriqSnapshots(
      JSON.stringify({
        snapshots: [
          {
            currency: "sol",
            score: 22.5,
            dimensions: [
              { name: "profit_earned", score: 1 },
              { key: "capital_efficiency", value: 40 },
              { dimension: "fee_efficiency", score: 50 },
              { name: "Consistency", score: 60 },
              { name: "loss-control", score: 70 },
            ],
            period: { from: "2026-12-01", to: "2026-12-21", label: "month" },
          },
        ],
      }),
    );
    expect(envelope).toHaveLength(1);
    expect(envelope[0]?.currency).toBe("sol");
    expect(envelope[0]?.dimensions).toEqual({
      profitEarned: 1,
      capitalEfficiency: 40,
      feeEfficiency: 50,
      consistency: 60,
      lossControl: 70,
    });
    expect(envelope[0]?.periodLabel).toBe("month");
  });

  // oxlint-disable-next-line complexity -- assertion-heavy parses multi-row CSV fixtures test.
  it("parses multi-row CSV fixtures and treats n/a cells as unknown", () => {
    const csv = [
      "currency,source,capturedAt,from,to,score,modelVersion,profit_earned,capital_efficiency,fee_efficiency,consistency,loss_control,positions_scored,excluded_incomplete,excluded_unverifiable_quality,excluded_ineligible,active_positions,active_pools,active_deposited_usd,active_current_value_usd",
      "usd,fabriq-csv,2026-12-21,2026-12-01,2026-12-21,44,lp-v9,1,48,49,83,78,24,0,0,3,1,1,50.04,50.32",
      "sol,fabriq-csv,2026-12-21,2026-12-01,2026-12-21,22.47,lp-v9,0,0,0,56.4,93.37,79,21,0,0,n/a,,,, ",
    ].join("\n");
    const snapshots = parseFabriqSnapshots(csv);
    expect(snapshots).toHaveLength(2);
    const usd = snapshots[0];
    expect(usd?.source).toBe("fabriq-csv");
    expect(usd?.currency).toBe("usd");
    expect(usd?.officialScore).toBe(44);
    expect(usd?.dimensions).toEqual({
      profitEarned: 1,
      capitalEfficiency: 48,
      feeEfficiency: 49,
      consistency: 83,
      lossControl: 78,
    });
    expect(usd?.coverage?.positionsScored).toBe(24);
    expect(usd?.coverage?.excludedIneligible).toBe(3);
    expect(usd?.activeSummary).toEqual({
      positions: 1,
      pools: 1,
      depositedUsd: 50.04,
      currentValueUsd: 50.32,
      withdrawnUsd: null,
      claimedFeesUsd: null,
      pendingFeesUsd: null,
    });
    expect(usd?.fromMs).toBe(Date.parse("2026-12-01T00:00:00.000Z"));
    expect(usd?.toMs).toBe(Date.parse("2026-12-21T23:59:59.999Z"));

    const sol = snapshots[1];
    expect(sol?.currency).toBe("sol");
    expect(sol?.dimensions.feeEfficiency).toBe(0);
    expect(sol?.dimensions.consistency).toBeCloseTo(56.4);
    expect(sol?.coverage?.excludedIncomplete).toBe(21);
    expect(sol?.activeSummary?.positions).toBeNull();
    expect(sol?.activeSummary?.depositedUsd).toBeNull();
    expect(sol?.officialScore).toBeCloseTo(22.47);
  });

  it("rejects empty, malformed, missing-currency, and invalid CSV snapshot inputs", () => {
    expect(() => parseFabriqSnapshots("   ")).toThrow("snapshot input is empty");
    expect(() => parseFabriqSnapshots("{not json}")).toThrow("invalid snapshot JSON");
    expect(() => parseFabriqSnapshots(JSON.stringify({ score: 44 }))).toThrow(
      'currency must be "usd" or "sol"',
    );
    expect(() => parseFabriqSnapshots(JSON.stringify({ score: 44, currency: "eur" }))).toThrow(
      'currency must be "usd" or "sol" (got eur)',
    );
    expect(() => parseFabriqSnapshots("currency,score\n")).toThrow("no data rows");
    expect(() => parseFabriqSnapshots("currency,score\nusd,not-a-number")).toThrow(
      "invalid CSV snapshot row 1",
    );
    expect(() => parseFabriqSnapshots("currency,score\n,44")).toThrow(
      'currency must be "usd" or "sol"',
    );
    expect(() => parseFabriqSnapshots(FABRIQ_USD_ANCHOR.currency, "csv")).toThrow("no data rows");
  });

  // oxlint-disable-next-line complexity -- assertion-heavy compares Prism to attached snapshot test.
  it("compares Prism dimensions/coverage/active scope to an attached snapshot", () => {
    const block = buildReportLpScore(
      [
        lpPosition({
          positionId: "cmp",
          poolAddress: "PoolCmp",
          depositedUsd: 100,
          realizedPnlUsd: 10,
          realizedPnlSol: 0.1,
          cumulativeFeesClaimedUsd: 2,
        }),
      ],
      NOW,
      [],
    );
    const snapshots = parseFabriqSnapshots(JSON.stringify(FABRIQ_USD_ANCHOR));
    const attached = attachLpScoreSnapshots(block, snapshots);
    expect(attached.snapshotComparisons).toHaveLength(1);
    const comparison = attached.snapshotComparisons?.[0];
    expect(comparison?.currency).toBe("usd");
    expect(comparison?.prism.modelVersion).toBe("prism-lp-diagnostic-v2");
    expect(comparison?.prism.official).toBe(false);
    expect(comparison?.prism.score).toBe(block.usd.score);
    expect(comparison?.prism.dimensions).toEqual(block.usd.dimensions);
    expect(comparison?.scoreDelta).toBeCloseTo((block.usd.score ?? 0) - 44, 2);
    expect(comparison?.dimensionDeltas.profitEarned).toBeCloseTo(
      (block.usd.dimensions.profitEarned ?? 0) - 1,
      2,
    );
    expect(comparison?.dimensionDeltas.capitalEfficiency).toBeCloseTo(
      (block.usd.dimensions.capitalEfficiency ?? 0) - 48,
      2,
    );
    expect(comparison?.dimensionDeltas.feeEfficiency).toBeCloseTo(
      (block.usd.dimensions.feeEfficiency ?? 0) - 49,
      2,
    );
    expect(comparison?.dimensionDeltas.consistency).toBeCloseTo(
      (block.usd.dimensions.consistency ?? 0) - 83,
      2,
    );
    expect(comparison?.dimensionDeltas.lossControl).toBeCloseTo(
      (block.usd.dimensions.lossControl ?? 0) - 78,
      2,
    );
    expect(comparison?.periodComparison).toEqual({
      prismFromMs: MONTH_START,
      prismToMs: NOW,
      snapshotFromMs: Date.parse("2026-12-01T00:00:00.000Z"),
      snapshotToMs: Date.parse("2026-12-21T23:59:59.999Z"),
      overlaps: true,
    });
    expect(comparison?.coverageComparison.local).toEqual(block.usd.coverage);
    expect(comparison?.coverageComparison.snapshot).toEqual(snapshots[0]?.coverage);
    expect(comparison?.coverageComparison.policyNote).toBe(block.policyCoverage.note);
    expect(comparison?.activeScopeComparison.local).toEqual(block.activeScope);
    expect(comparison?.activeScopeComparison.snapshot).toEqual(snapshots[0]?.activeSummary);
    expect(comparison?.notes.join(" ")).toContain("official:false");
    expect(comparison?.notes.join(" ")).toContain("Fabriq excludes network fees");
    expect(attachLpScoreSnapshots(block, [])).toBe(block);
  });

  // oxlint-disable-next-line complexity -- assertion-heavy flags out-of-period/incomplete snapshots test.
  it("flags out-of-period, non-ready, and coverage-less snapshots and formats comparison lines", () => {
    const block = buildReportLpScore(
      [
        lpPosition({
          positionId: "cmp-sol",
          poolAddress: "PoolCmpSol",
          depositedUsd: 100,
          realizedPnlUsd: 10,
          realizedPnlSol: 0.1,
        }),
      ],
      NOW,
      [],
    );
    const solSnapshots = parseFabriqSnapshots(
      JSON.stringify({
        source: "manual-sol",
        currency: "sol",
        status: "provisional",
        score: 25.5,
        captured_at: "2026-12-21",
        period: { from: "2026-11-01", to: "2026-11-30" },
        dimensions: { profit_earned: 0, capital_efficiency: 3, fee_efficiency: 2 },
      }),
    );
    const attached = attachLpScoreSnapshots(block, solSnapshots);
    const comparison = attached.snapshotComparisons?.[0];
    expect(comparison?.currency).toBe("sol");
    expect(comparison?.prism.score).toBe(block.sol.score);
    expect(comparison?.scoreDelta).toBeCloseTo((block.sol.score ?? 0) - 25.5, 2);
    expect(comparison?.dimensionDeltas.lossControl).toBeNull();
    expect(comparison?.periodComparison.overlaps).toBe(false);
    expect(comparison?.coverageComparison.snapshot).toBeNull();
    expect(comparison?.notes.join(" ")).toContain("does not overlap");
    expect(comparison?.notes.join(" ")).toContain('status is "provisional"');
    expect(comparison?.notes.join(" ")).toContain("no coverage counters");

    const lines = formatLpScoreSnapshotComparisons(attached.snapshotComparisons ?? []);
    const text = lines.join("\n");
    expect(lines[0]).toBe("  External Fabriq snapshot comparison (manual fixture; no network)");
    expect(text).toContain("SOL manual-sol captured 2026-12-21");
    expect(text).toContain("score Fabriq 25.5 vs Prism");
    expect(text).toContain("dimensions (Fabriq/Prism/Δ)");
    expect(text).toContain("policy-excluded n/a/n/a");
    expect(text).toContain("Fabriq n/a");
  });
});

interface CliReportEnvelope {
  readonly lpScore?: {
    readonly modelVersion: string;
    readonly official: boolean;
    readonly sol: CliLpScore;
    readonly usd: CliLpScore;
    readonly activeScope: {
      readonly includedInScore: boolean;
      readonly positions: number;
      readonly pools: number;
      readonly depositedUsd: number | null;
      readonly currentValueUsd: number | null;
      readonly claimedFeesUsd: number | null;
      readonly claimedRewardsUsd: number | null;
      readonly unrealizedPnlUsd: number | null;
    };
    readonly policyCoverage: {
      readonly estimated: boolean;
      readonly status: string;
      readonly excludedIneligible: number | null;
      readonly excludedUnverifiableQuality: number | null;
      readonly note: string;
    };
    readonly calibration: {
      readonly profile: string;
      readonly confidence: string;
      readonly official: boolean;
      readonly anchors: ReadonlyArray<string>;
    };
    readonly snapshotComparisons?: ReadonlyArray<{
      readonly scoreDelta: number | null;
      readonly prism: { readonly score: number | null };
      readonly snapshot: {
        readonly officialScore: number | null;
        readonly coverage: { readonly positionsScored: number | null } | null;
      };
      readonly coverageComparison: {
        readonly snapshot: { readonly positionsScored: number | null } | null;
        readonly policyNote: string;
      };
      readonly periodComparison: { readonly overlaps: boolean | null };
    }>;
  };
}

interface CliLpScore {
  readonly modelVersion: string;
  readonly official: boolean;
  readonly scope: string;
  readonly score: number | null;
  readonly metrics: { readonly netPnl: number | null };
  readonly coverage: {
    readonly closedInPeriod: number;
    readonly scored: number;
    readonly excludedOpen: number;
    readonly includedOpen: number;
  };
}

function cliEnv(home: string, dbPath: string) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries({
    ...process.env,
    NO_COLOR: "1",
    HOME: home,
    PRISM_INSTALL_DIR: path.join(home, "install"),
    PRISM_CONFIG_DIR: path.join(home, ".config", "prism"),
    PRISM_DATA_DIR: path.join(home, ".local", "share", "prism"),
    SQLITE_DB_PATH: dbPath,
    // CI exports WALLET_PRIVATE_KEY=test-private-key; clear it so the report
    // CLI never tries to load a placeholder wallet and log a base58 error.
    WALLET_PRIVATE_KEY: "",
  })) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

async function runReport(
  home: string,
  dbPath: string,
  args: ReadonlyArray<string>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn([process.execPath, CLI, "report", ...args], {
    env: cliEnv(home, dbPath),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

async function seedCliLedger(dbPath: string, nowMs: number): Promise<void> {
  const layer = DbLive(dbPath);
  const seed = Effect.gen(function* () {
    const db = yield* DbService;
    yield* db.savePosition(
      makePosition({
        poolAddress: "PoolCliA",
        positionId: "cli-closed",
        positionPubKey: "cli-closed",
        depositedUsd: 100,
        currentValueUsd: 100,
        entryPriceUsd: 150,
        entrySolPriceUsd: 100,
        timestamp: nowMs - 5 * 86_400_000,
        closedAt: nowMs - 3_600_000,
        realizedPnlUsd: 20,
        realizedPnlSol: 0.2,
        cumulativeFeesClaimedUsd: 4,
        cumulativeFeesClaimedSol: 0.04,
        cumulativeRewardsClaimedUsd: 1,
        cumulativeRewardsClaimedSol: 0.01,
        entryOverheadUsd: 2,
      }),
    );
    yield* db.savePosition(
      makePosition({
        poolAddress: "PoolCliB",
        positionId: "cli-incomplete",
        positionPubKey: null,
        depositedUsd: 100,
        currentValueUsd: 100,
        entryPriceUsd: 150,
        entrySolPriceUsd: 100,
        timestamp: nowMs - 3 * 86_400_000,
        closedAt: nowMs - 2 * 3_600_000,
        realizedPnlUsd: null,
        realizedPnlSol: null,
      }),
    );
    yield* db.savePosition(
      makePosition({
        poolAddress: "PoolCliC",
        positionId: "cli-open",
        positionPubKey: "cli-open",
        depositedUsd: 100,
        currentValueUsd: 105,
        entryPriceUsd: 150,
        entrySolPriceUsd: 100,
        timestamp: nowMs - 2 * 86_400_000,
        cumulativeFeesClaimedUsd: 2,
        cumulativeFeesClaimedSol: 0.02,
        cumulativeRewardsClaimedUsd: 1,
        cumulativeRewardsClaimedSol: 0.01,
      }),
    );
  });
  await Effect.runPromise(
    asOwner<Effect.Effect<void, Error, never>>(seed.pipe(Effect.provide(layer))),
  );
}

function monthToDateSnapshotFixture(nowMs: number) {
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const monthStart = `${today.slice(0, 7)}-01`;
  return {
    ...FABRIQ_USD_ANCHOR,
    source: "fabriq-cli-fixture",
    captured_at: new Date(nowMs).toISOString(),
    period: { from: monthStart, to: today, label: "this-month-utc" },
  };
}

describe("prism report LP score calibration CLI integration", () => {
  // oxlint-disable-next-line complexity -- assertion-heavy CLI snapshot and scope integration test.
  it("compares a manual snapshot and exposes closed-only vs open-inclusive scope", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-lp-cal-cli-"));
    const dbPath = path.join(home, "prism.db");
    const snapshotPath = path.join(home, "fabriq-snapshot.json");
    const nowMs = Date.now();
    try {
      fs.writeFileSync(snapshotPath, JSON.stringify(monthToDateSnapshotFixture(nowMs), null, 2));
      await seedCliLedger(dbPath, nowMs);

      const closedResult = await runReport(home, dbPath, [
        "--json",
        "--fabriq-snapshot",
        snapshotPath,
      ]);
      expect(closedResult.stderr).toBe("");
      expect(closedResult.exitCode).toBe(0);
      const closedJson: JsonValue = JSON.parse(closedResult.stdout.trim());
      // SAFETY: JSON.parse of our own --json envelope; validated below with the frozen contract.
      const closedParsed = JSON.parse(closedResult.stdout.trim()) as CliReportEnvelope;
      expect(closedParsed.lpScore?.modelVersion).toBe("prism-lp-diagnostic-v2");
      expect(closedParsed.lpScore?.official).toBe(false);
      expect(closedParsed.lpScore?.sol.scope).toBe("closed-only");
      expect(closedParsed.lpScore?.usd.scope).toBe("closed-only");
      expect(closedParsed.lpScore?.usd.coverage.closedInPeriod).toBe(2);
      expect(closedParsed.lpScore?.usd.coverage.scored).toBe(1);
      expect(closedParsed.lpScore?.usd.coverage.excludedOpen).toBe(1);
      expect(closedParsed.lpScore?.usd.coverage.includedOpen).toBe(0);
      expect(closedParsed.lpScore?.usd.metrics.netPnl).toBeCloseTo(20);
      expect(closedParsed.lpScore?.sol.metrics.netPnl).toBeCloseTo(0.2);
      expect(closedParsed.lpScore?.activeScope).toMatchObject({
        includedInScore: false,
        positions: 1,
        pools: 1,
        depositedUsd: 100,
        currentValueUsd: 105,
        claimedFeesUsd: 2,
        claimedRewardsUsd: 1,
        unrealizedPnlUsd: 8,
      });
      expect(closedParsed.lpScore?.policyCoverage).toMatchObject({
        estimated: false,
        status: "unavailable",
        excludedIneligible: null,
        excludedUnverifiableQuality: null,
      });
      expect(closedParsed.lpScore?.policyCoverage.note).toContain("excluded_ineligible");
      expect(closedParsed.lpScore?.calibration.profile).toBe("fabriq-snapshot-2026-12-21");
      expect(closedParsed.lpScore?.calibration.confidence).toBe("heuristic");
      expect(closedParsed.lpScore?.calibration.official).toBe(false);
      const comparison = closedParsed.lpScore?.snapshotComparisons?.[0];
      expect(comparison?.snapshot.officialScore).toBe(44);
      expect(comparison?.coverageComparison.snapshot?.positionsScored).toBe(24);
      expect(comparison?.coverageComparison.policyNote).toContain("excluded_ineligible");
      expect(comparison?.periodComparison.overlaps).toBe(true);
      expect(comparison?.prism.score).toBe(closedParsed.lpScore?.usd.score);
      expect(comparison?.scoreDelta).toBeCloseTo((closedParsed.lpScore?.usd.score ?? 0) - 44, 2);
      // SAFETY: parsed JSON is plain data; the frozen contract validator checks the shape.
      expect(validateCliEnvelope("report", closedJson)).toEqual({
        ok: true,
        issues: [],
      });

      const openResult = await runReport(home, dbPath, [
        "--json",
        "--lp-include-open",
        "--fabriq-snapshot",
        snapshotPath,
      ]);
      expect(openResult.exitCode).toBe(0);
      const openJson: JsonValue = JSON.parse(openResult.stdout.trim());
      // SAFETY: JSON.parse of our own --json envelope; validated below with the frozen contract.
      const openParsed = JSON.parse(openResult.stdout.trim()) as CliReportEnvelope;
      expect(openParsed.lpScore?.usd.scope).toBe("closed-plus-open-diagnostic");
      expect(openParsed.lpScore?.sol.scope).toBe("closed-plus-open-diagnostic");
      expect(openParsed.lpScore?.usd.coverage.includedOpen).toBe(1);
      expect(openParsed.lpScore?.usd.coverage.excludedOpen).toBe(0);
      // Closed USD +20, open mark +$5 + fees $2 + rewards $1 => +$8.
      expect(openParsed.lpScore?.usd.metrics.netPnl).toBeCloseTo(28);
      // Closed SOL +0.2, open exact-claim +$5/100 + 0.02 + 0.01 => +0.08.
      expect(openParsed.lpScore?.sol.metrics.netPnl).toBeCloseTo(0.28);
      expect(openParsed.lpScore?.activeScope.includedInScore).toBe(true);
      // SAFETY: parsed JSON is plain data; the frozen contract validator checks the shape.
      expect(validateCliEnvelope("report", openJson)).toEqual({
        ok: true,
        issues: [],
      });

      const humanResult = await runReport(home, dbPath, [
        "--lp-include-open",
        "--fabriq-snapshot",
        snapshotPath,
      ]);
      expect(humanResult.exitCode).toBe(0);
      expect(humanResult.stdout).toContain("LP score diagnostic (");
      expect(humanResult.stdout).toContain("not an official Fabriq score");
      expect(humanResult.stdout).toContain("active scope: 1 position / 1 pool");
      expect(humanResult.stdout).toContain("included in open-inclusive diagnostic");
      expect(humanResult.stdout).toContain("Fabriq policy coverage — unavailable locally");
      expect(humanResult.stdout).toContain("one token Jupiter-verified");
      expect(humanResult.stdout).toContain("External Fabriq snapshot comparison");
      expect(humanResult.stdout).toContain("dimensions (Fabriq/Prism/Δ)");
      expect(humanResult.stdout).toContain("Fabriq 44.0 vs Prism");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);

  it("fails the report command cleanly on an invalid snapshot fixture", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-lp-cal-cli-bad-"));
    const dbPath = path.join(home, "prism.db");
    const snapshotPath = path.join(home, "bad-snapshot.json");
    try {
      fs.writeFileSync(snapshotPath, JSON.stringify({ score: 44, currency: "eur" }));
      const result = await runReport(home, dbPath, ["--json", "--fabriq-snapshot", snapshotPath]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('currency must be "usd" or "sol"');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
});
