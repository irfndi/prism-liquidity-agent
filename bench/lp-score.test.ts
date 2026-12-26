import { describe, it, expect } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import * as Effect from "effect/Effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { buildReportAnalytics } from "../engine/report-analytics.js";
import { buildReportLpScore, type LpScoreInput, type LpScorePosition } from "../engine/lp-score.js";
import { validateCliEnvelope } from "../engine/harness-contracts.js";
import type { JsonValue } from "../engine/types.js";
import { makePosition } from "./helpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const MONTH_START = Date.UTC(2026, 11, 1, 0, 0, 0);
const NOV_CLOSE = Date.UTC(2026, 10, 30, 23, 0, 0);
const LP_SCORE_MODEL_VERSION = "prism-lp-diagnostic-v2";
const LP_SCORE_WEIGHTS = {
  profitEarned: 0.3,
  capitalEfficiency: 0.2,
  feeEfficiency: 0.2,
  consistency: 0.15,
  lossControl: 0.15,
} as const;

function computeLpScore(input: LpScoreInput, nowMs = NOW) {
  const block = buildReportLpScore(input.positions, nowMs, input.openPositions);
  return input.currency === "sol" ? block.sol : block.usd;
}

function closedPosition(
  overrides: Partial<LpScorePosition> & { readonly closedAt: number },
): LpScorePosition {
  return {
    positionId: overrides.positionId ?? "pos",
    poolAddress: overrides.poolAddress ?? "PoolA",
    depositedUsd: overrides.depositedUsd === undefined ? 100 : overrides.depositedUsd,
    cumulativeFeesClaimedUsd: overrides.cumulativeFeesClaimedUsd ?? 0,
    cumulativeRewardsClaimedUsd: overrides.cumulativeRewardsClaimedUsd ?? 0,
    closedAt: overrides.closedAt,
    paperExitedAt: overrides.paperExitedAt ?? null,
    realizedPnlUsd: overrides.realizedPnlUsd === undefined ? 0 : overrides.realizedPnlUsd,
    realizedPnlSol: overrides.realizedPnlSol,
    entrySolPriceUsd: overrides.entrySolPriceUsd === undefined ? 100 : overrides.entrySolPriceUsd,
    positionPubKey: overrides.positionPubKey,
    entryOverheadUsd: overrides.entryOverheadUsd,
  };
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

describe("internal LP score diagnostic", () => {
  it("returns insufficient_data with honest coverage for open, dust, prior-period, and unpriced rows", () => {
    const positions = [
      makePosition({ positionId: "open", depositedUsd: 100, realizedPnlUsd: null }),
      makePosition({
        positionId: "dust",
        depositedUsd: 5,
        realizedPnlUsd: 1,
        realizedPnlSol: 0.01,
        closedAt: NOW - 3_600_000,
      }),
      makePosition({
        positionId: "prior",
        depositedUsd: 100,
        realizedPnlUsd: 10,
        realizedPnlSol: 0.1,
        closedAt: NOV_CLOSE,
      }),
      makePosition({
        positionId: "unpriced",
        depositedUsd: 100,
        realizedPnlUsd: null,
        realizedPnlSol: null,
        closedAt: NOW - 3_600_000,
      }),
    ];
    const usd = computeLpScore(baseInput({ positions }));
    expect(usd.status).toBe("insufficient_data");
    expect(usd.modelVersion).toBe(LP_SCORE_MODEL_VERSION);
    expect(usd.official).toBe(false);
    expect(usd.score).toBeNull();
    expect(usd.dimensions.profitEarned).toBeNull();
    expect(usd.metrics.netPnl).toBeNull();
    expect(usd.coverage).toEqual({
      closedInPeriod: 2,
      scored: 0,
      excludedDust: 1,
      excludedIncomplete: 1,
      excludedOpen: 1,
      includedOpen: 0,
      excludedOutsidePeriod: 1,
      excludedRentUnaccounted: 0,
      excludedQuarantined: 0,
      quarantinedByReason: {
        tx_history_backfill: 0,
        empty_reap: 0,
        zero_fill_unverified: 0,
        zero_deposit: 0,
      },
      coverageComplete: false,
      incompleteSharePct: 100,
    });
    expect(usd.evidence).toEqual({
      activeWeeks: 0,
      requiredWeeks: 4,
      factor: 0,
      level: "limited",
      qualifyingProfitThreshold: 100,
      qualifyingProfitMet: false,
    });

    const sol = computeLpScore(baseInput({ positions, currency: "sol" }));
    expect(sol.status).toBe("insufficient_data");
    expect(sol.coverage.excludedIncomplete).toBe(1);
  });

  it("excludes live closes after the rent epoch without measured entry overhead, never paper rows", () => {
    const rentEpochMs = Date.parse("2026-08-09T00:00:00Z");
    const live = {
      closedAt: NOW - 3_600_000,
      positionPubKey: "live-pos",
      depositedUsd: 100,
      realizedPnlUsd: 20,
      realizedPnlSol: 0.2,
      entrySolPriceUsd: 100,
    } as const;
    const positions = [
      closedPosition({ ...live, positionId: "live-null-overhead", entryOverheadUsd: null }),
      closedPosition({ ...live, positionId: "live-zero-overhead", entryOverheadUsd: 0 }),
      closedPosition({ ...live, positionId: "live-missing-overhead" }),
      closedPosition({ ...live, positionId: "live-measured", entryOverheadUsd: 2.96 }),
      closedPosition({
        ...live,
        positionId: "live-pre-epoch",
        closedAt: rentEpochMs - 1,
        entryOverheadUsd: null,
      }),
      closedPosition({
        ...live,
        positionId: "paper-legacy",
        positionPubKey: null,
        entryOverheadUsd: null,
      }),
    ];
    const usd = computeLpScore(baseInput({ positions }));
    expect(usd.coverage.excludedRentUnaccounted).toBe(3);
    expect(usd.coverage.excludedIncomplete).toBe(0);
    // Scored in the December MTD window: the measured live row + the paper row.
    // The pre-epoch August row is outside this window (asserted below directly).
    expect(usd.coverage.scored).toBe(2);
    expect(usd.coverage.excludedOutsidePeriod).toBe(1);
    expect(usd.metrics.netPnl).toBeCloseTo(40);
    expect(usd.metrics.totalDeposits).toBeCloseTo(200);
    expect(usd.coverage.coverageComplete).toBe(false);
    expect(usd.coverage.incompleteSharePct).toBeCloseTo(60);
    expect(usd.status).toBe("provisional");

    const sol = computeLpScore(baseInput({ positions, currency: "sol" }));
    expect(sol.coverage.excludedRentUnaccounted).toBe(3);
    expect(sol.coverage.scored).toBe(2);

    // The rent epoch boundary is inclusive (on/after 2026-08-09), while a
    // pre-epoch live close scores even without measured overhead. Exercised
    // through the direct kernel with an August window (the MTD helper above
    // cannot see August rows from a December `now`).
    const epochWindow = buildReportLpScore(
      [
        closedPosition({
          ...live,
          positionId: "live-pre-epoch",
          closedAt: rentEpochMs - 1,
          entryOverheadUsd: null,
        }),
        closedPosition({
          ...live,
          positionId: "live-at-epoch",
          closedAt: rentEpochMs,
          entryOverheadUsd: null,
        }),
      ],
      Date.parse("2026-08-15T12:00:00Z"),
    ).usd;
    expect(epochWindow.coverage.scored).toBe(1);
    expect(epochWindow.coverage.excludedRentUnaccounted).toBe(1);
    expect(epochWindow.coverage.incompleteSharePct).toBeCloseTo(50);
    expect(epochWindow.status).toBe("provisional");
  });

  it("counts unknown or non-positive deposits as incomplete instead of dust", () => {
    const positions = [
      closedPosition({
        positionId: "null-deposit",
        depositedUsd: null,
        realizedPnlUsd: 5,
        realizedPnlSol: 0.05,
        closedAt: NOW - 3_600_000,
      }),
      closedPosition({
        positionId: "zero-deposit",
        depositedUsd: 0,
        realizedPnlUsd: 5,
        realizedPnlSol: 0.05,
        closedAt: NOW - 3_600_000,
      }),
      closedPosition({
        positionId: "negative-deposit",
        depositedUsd: -1,
        realizedPnlUsd: 5,
        realizedPnlSol: 0.05,
        closedAt: NOW - 3_600_000,
      }),
      closedPosition({
        positionId: "tiny-known",
        depositedUsd: 5,
        realizedPnlUsd: 1,
        realizedPnlSol: 0.01,
        closedAt: NOW - 3_600_000,
      }),
      closedPosition({
        positionId: "scored",
        depositedUsd: 100,
        realizedPnlUsd: 1,
        realizedPnlSol: 0.01,
        closedAt: NOW - 3_600_000,
      }),
    ];
    const usd = computeLpScore(baseInput({ positions }));
    expect(usd.coverage.excludedIncomplete).toBe(3);
    expect(usd.coverage.excludedDust).toBe(1);
    expect(usd.coverage.scored).toBe(1);
    expect(usd.metrics.netPnl).toBeCloseTo(1);
    expect(usd.metrics.totalDeposits).toBeCloseTo(100);
    expect(usd.coverage.coverageComplete).toBe(false);
    expect(usd.coverage.incompleteSharePct).toBeCloseTo(75);
    expect(usd.status).toBe("provisional");
  });

  it("threads open positions into excludedOpen without scoring them", () => {
    const openRow = (overrides: Partial<LpScorePosition> = {}): LpScorePosition => ({
      positionId: "open-a",
      poolAddress: "PoolA",
      depositedUsd: 100,
      cumulativeFeesClaimedUsd: 0,
      cumulativeRewardsClaimedUsd: 0,
      closedAt: null,
      realizedPnlUsd: 99,
      realizedPnlSol: 0.99,
      entrySolPriceUsd: 100,
      ...overrides,
    });
    const closed: LpScorePosition[] = [
      closedPosition({
        positionId: "closed",
        depositedUsd: 100,
        realizedPnlUsd: 4,
        realizedPnlSol: 0.04,
        closedAt: NOW - 2 * 3_600_000,
      }),
      openRow({ positionId: "open-in-positions" }),
    ];
    const openPositions: LpScorePosition[] = [
      openRow(),
      // Even a stale snapshot row carrying a close-like timestamp must never
      // enter a dimension when threaded through openPositions.
      closedPosition({
        positionId: "open-b",
        depositedUsd: 100,
        realizedPnlUsd: 99,
        realizedPnlSol: 0.99,
        closedAt: NOW - 3_600_000,
      }),
    ];
    const usd = computeLpScore(baseInput({ positions: closed, openPositions }));
    expect(usd.coverage.excludedOpen).toBe(3);
    expect(usd.coverage.closedInPeriod).toBe(1);
    expect(usd.coverage.scored).toBe(1);
    expect(usd.metrics.netPnl).toBeCloseTo(4);
    expect(usd.metrics.totalDeposits).toBeCloseTo(100);
    expect(usd.coverage.coverageComplete).toBe(true);
  });

  it("holds ready until the sample is broad, weekly, and coverage-complete; >25% untrustworthy stays provisional", () => {
    const readyNow = Date.UTC(2026, 11, 31, 12, 0, 0);
    const dates = [
      "2026-12-02",
      "2026-12-03",
      "2026-12-04",
      "2026-12-09",
      "2026-12-10",
      "2026-12-11",
      "2026-12-16",
      "2026-12-17",
      "2026-12-18",
      "2026-12-23",
      "2026-12-24",
      "2026-12-25",
    ];
    const scoredRows = dates.map((date, index) =>
      closedPosition({
        positionId: `ready-${index}`,
        poolAddress: `Pool${index % 3}`,
        depositedUsd: 100,
        cumulativeFeesClaimedUsd: 1,
        realizedPnlUsd: 2,
        realizedPnlSol: 0.02,
        entrySolPriceUsd: 100,
        closedAt: Date.parse(`${date}T12:00:00Z`),
      }),
    );
    const ready = computeLpScore(baseInput({ positions: scoredRows }), readyNow);
    expect(ready.coverage.coverageComplete).toBe(true);
    expect(ready.coverage.incompleteSharePct).toBe(0);
    expect(ready.status).toBe("ready");
    expect(ready.evidence).toEqual({
      activeWeeks: 4,
      requiredWeeks: 4,
      factor: 1,
      level: "full",
      qualifyingProfitThreshold: 100,
      qualifyingProfitMet: false,
    });

    // Exactly 25% untrustworthy (4 of 16) stays within the cohort-bias guard.
    const boundaryRows = [
      ...scoredRows,
      ...Array.from({ length: 4 }, (_, index) =>
        closedPosition({
          positionId: `boundary-incomplete-${index}`,
          depositedUsd: 100,
          realizedPnlUsd: null,
          realizedPnlSol: null,
          closedAt: Date.parse("2026-12-10T12:00:00Z"),
        }),
      ),
    ];
    const boundary = computeLpScore(baseInput({ positions: boundaryRows }), readyNow);
    expect(boundary.coverage.excludedIncomplete).toBe(4);
    expect(boundary.coverage.incompleteSharePct).toBeCloseTo(25);
    expect(boundary.coverage.coverageComplete).toBe(true);
    expect(boundary.status).toBe("ready");

    // Above 25% (incomplete + rent-unaccounted) drops completeness and holds
    // the status provisional even though 12 priced closes were scored.
    const biasedRows = [
      ...scoredRows,
      ...Array.from({ length: 3 }, (_, index) =>
        closedPosition({
          positionId: `biased-incomplete-${index}`,
          depositedUsd: 100,
          realizedPnlUsd: null,
          realizedPnlSol: null,
          closedAt: Date.parse("2026-12-10T12:00:00Z"),
        }),
      ),
      ...Array.from({ length: 2 }, (_, index) =>
        closedPosition({
          positionId: `biased-rent-${index}`,
          depositedUsd: 100,
          realizedPnlUsd: 5,
          realizedPnlSol: 0.05,
          closedAt: Date.parse("2026-12-11T12:00:00Z"),
          positionPubKey: `biased-live-${index}`,
          entryOverheadUsd: null,
        }),
      ),
    ];
    const biased = computeLpScore(baseInput({ positions: biasedRows }), readyNow);
    expect(biased.coverage.scored).toBe(12);
    expect(biased.coverage.excludedIncomplete).toBe(3);
    expect(biased.coverage.excludedRentUnaccounted).toBe(2);
    expect(biased.coverage.incompleteSharePct).toBeCloseTo((5 / 17) * 100);
    expect(biased.coverage.coverageComplete).toBe(false);
    expect(biased.status).toBe("provisional");
    expect(biased.score).not.toBeNull();
    expect(biased.evidence.factor).toBeLessThan(1);
  });

  it("caps the evidence factor by sample size as well as weeks and coverage", () => {
    const readyNow = Date.UTC(2026, 11, 31, 12, 0, 0);
    const sample = (dates: ReadonlyArray<string>) =>
      computeLpScore(
        baseInput({
          positions: dates.map((date, index) =>
            closedPosition({
              positionId: `sample-${index}`,
              depositedUsd: 100,
              realizedPnlUsd: 1,
              realizedPnlSol: 0.01,
              closedAt: Date.parse(`${date}T12:00:00Z`),
            }),
          ),
        }),
        readyNow,
      );
    const fiveAcrossFourWeeks = sample([
      "2026-12-02",
      "2026-12-09",
      "2026-12-16",
      "2026-12-23",
      "2026-12-24",
    ]);
    expect(fiveAcrossFourWeeks.evidence.activeWeeks).toBe(4);
    expect(fiveAcrossFourWeeks.evidence.factor).toBeCloseTo(0.5);
    expect(fiveAcrossFourWeeks.evidence.level).toBe("developing");
    expect(fiveAcrossFourWeeks.status).toBe("provisional");

    const threeAcrossTwoWeeks = sample(["2026-12-02", "2026-12-09", "2026-12-10"]);
    expect(threeAcrossTwoWeeks.evidence.activeWeeks).toBe(2);
    expect(threeAcrossTwoWeeks.evidence.factor).toBeCloseTo(0.3);
    expect(threeAcrossTwoWeeks.evidence.level).toBe("limited");
  });

  it("scores both currencies independently and lets SOL move disagree with USD", () => {
    const positions = [
      closedPosition({
        positionId: "sol-rally",
        depositedUsd: 100,
        cumulativeFeesClaimedUsd: 6,
        realizedPnlUsd: 5,
        realizedPnlSol: -0.01,
        entrySolPriceUsd: 100,
        closedAt: NOW - 6 * 3_600_000,
      }),
    ];
    const usd = computeLpScore(baseInput({ positions, currency: "usd" }));
    const sol = computeLpScore(baseInput({ positions, currency: "sol" }));
    expect(usd.status).toBe("provisional");
    expect(sol.status).toBe("provisional");
    expect(usd.metrics.netPnl).toBe(5);
    expect(sol.metrics.netPnl).toBe(-0.01);
    expect(usd.dimensions.profitEarned).toBeGreaterThan(0);
    expect(usd.dimensions.feeEfficiency).toBeGreaterThan(50);
    // Net-negative SOL PnL gets no profit credit, but liquidity losses above
    // fees keep partial fee-efficiency credit instead of clamping to 0.
    expect(sol.dimensions.profitEarned).toBe(0);
    expect(sol.dimensions.feeEfficiency).toBeGreaterThan(0);
    expect(sol.dimensions.feeEfficiency).toBeLessThan(60);
    expect(usd.score ?? 0).toBeGreaterThan(sol.score ?? 0);
    expect(sol.dimensions.lossControl).toBeCloseTo(100 * Math.exp(-1 / 3.5), 1);
  });

  it("produces the card-like low-profit/high-consistency/high-loss-control shape and exact weighted arithmetic", () => {
    const positions = [1, 2, 3].flatMap((day) =>
      ["PoolA", "PoolB"].map((poolAddress) =>
        closedPosition({
          positionId: `${poolAddress}-${day}`,
          poolAddress,
          depositedUsd: 100,
          cumulativeFeesClaimedUsd: 10,
          realizedPnlUsd: 0.05,
          realizedPnlSol: 0.0005,
          entrySolPriceUsd: 100,
          closedAt: Date.UTC(2026, 11, 1 + day, 12, 0, 0),
        }),
      ),
    );
    const sol = computeLpScore(baseInput({ positions, currency: "sol" }));
    expect(sol.status).toBe("provisional");
    expect(sol.score).not.toBeNull();
    const dimensions = sol.dimensions;
    expect(dimensions.profitEarned).toBeLessThan(1);
    expect(dimensions.capitalEfficiency).toBeLessThan(5);
    expect(dimensions.feeEfficiency).toBeGreaterThan(45);
    expect(dimensions.feeEfficiency).toBeLessThan(60);
    expect(dimensions.consistency).toBe(100);
    expect(dimensions.lossControl).toBe(100);
    const expectedWeighted =
      LP_SCORE_WEIGHTS.profitEarned * (dimensions.profitEarned ?? 0) +
      LP_SCORE_WEIGHTS.capitalEfficiency * (dimensions.capitalEfficiency ?? 0) +
      LP_SCORE_WEIGHTS.feeEfficiency * (dimensions.feeEfficiency ?? 0) +
      LP_SCORE_WEIGHTS.consistency * (dimensions.consistency ?? 0) +
      LP_SCORE_WEIGHTS.lossControl * (dimensions.lossControl ?? 0);
    expect(sol.score).toBeCloseTo(expectedWeighted, 0);
    expect(sol.score).toBeLessThan(45);
    expect(sol.coverage.scored).toBe(6);
    expect(sol.metrics.profitSource).toBe("fees");
    expect(sol.metrics.liquidityPnl).toBeLessThan(0);
  });

  it("counts neutral closes as half wins and rewards spread across pools and days", () => {
    const spread = [
      ["PoolA", 1, 2],
      ["PoolB", 1, 2],
      ["PoolA", 2, 2],
      ["PoolB", 2, 2],
      ["PoolA", 3, -2],
      ["PoolB", 3, -2],
    ] as const;
    const positions = spread.map(([poolAddress, day, pnl]) =>
      closedPosition({
        positionId: `${poolAddress}-${day}`,
        poolAddress,
        depositedUsd: 100,
        cumulativeFeesClaimedUsd: Math.max(pnl, 0),
        realizedPnlUsd: pnl,
        realizedPnlSol: pnl / 100,
        entrySolPriceUsd: 100,
        closedAt: Date.UTC(2026, 11, day, 12, 0, 0),
      }),
    );
    const result = computeLpScore(baseInput({ positions }));
    // 4 wins, 2 losses => 66.67% win rate; even 2-pool and 2-positive-day spread.
    expect(result.metrics.winRatePct).toBeCloseTo((4 / 6) * 100);
    // v2 concave partial-credit curve: raw = 60% win rate + 20% pool + 20% day = 0.8.
    expect(result.dimensions.consistency).toBeCloseTo(100 * Math.pow(0.8, 0.45), 1);

    const neutral = computeLpScore(
      baseInput({
        positions: [
          closedPosition({
            positionId: "neutral",
            depositedUsd: 100,
            realizedPnlUsd: 0,
            realizedPnlSol: 0,
            closedAt: Date.UTC(2026, 11, 5, 12, 0, 0),
          }),
        ],
      }),
    );
    expect(neutral.metrics.winRatePct).toBe(50);
    // Neutral close = half win credit (raw 0.3), shaped by the v2 concave curve.
    expect(neutral.dimensions.consistency).toBeCloseTo(100 * Math.pow(0.3, 0.45), 1);
  });

  it("scores fee efficiency with partial credit past the IL/fee break-even and recognizes rewards-only outcomes", () => {
    const rows = (overrides: Partial<LpScorePosition>) =>
      [1, 2, 3].map((day) =>
        closedPosition({
          ...overrides,
          positionId: `fee-${day}`,
          poolAddress: `Pool${day}`,
          closedAt: Date.UTC(2026, 11, day, 12, 0, 0),
        }),
      );
    const feePure = computeLpScore(
      baseInput({
        positions: rows({
          cumulativeFeesClaimedUsd: 5,
          realizedPnlUsd: 5,
          realizedPnlSol: 0.05,
          entrySolPriceUsd: 100,
        }),
      }),
    );
    expect(feePure.dimensions.feeEfficiency).toBe(100);
    expect(feePure.metrics.profitSource).toBe("fees");
    expect(feePure.metrics.liquidityPnl).toBeCloseTo(0);
    expect(feePure.metrics.retainedFeePct).toBeCloseTo(100);
    expect(feePure.metrics.feeShareOfProfit).toBeCloseTo(100);

    const rewardsOnly = computeLpScore(
      baseInput({
        positions: rows({
          cumulativeRewardsClaimedUsd: 5,
          realizedPnlUsd: 5,
          realizedPnlSol: 0.05,
          entrySolPriceUsd: 100,
        }),
      }),
    );
    expect(rewardsOnly.dimensions.feeEfficiency).toBe(0);
    expect(rewardsOnly.metrics.profitSource).toBe("rewards");

    const ilErased = computeLpScore(
      baseInput({
        positions: rows({
          cumulativeFeesClaimedUsd: 10,
          realizedPnlUsd: -1,
          realizedPnlSol: -0.01,
          entrySolPriceUsd: 100,
        }),
      }),
    );
    // fees 30, liquidity PnL -33 => IL/fee burden 1.1; partial credit survives
    // (100 e^(-0.65 * 1.1) ~= 48.9) instead of collapsing to 0.
    expect(ilErased.dimensions.feeEfficiency).toBeCloseTo(100 * Math.exp(-0.65 * (33 / 30)), 1);
    expect(ilErased.dimensions.feeEfficiency).toBeGreaterThan(40);
    expect(ilErased.metrics.profitSource).toBe("no_profit");
    expect(ilErased.metrics.retainedFeePct).toBe(0);
  });

  it("degrades loss control with deeper worst losses and drawdowns", () => {
    const base = (pnl: number) =>
      computeLpScore(
        baseInput({
          positions: [
            closedPosition({
              positionId: "loss",
              poolAddress: "PoolA",
              depositedUsd: 100,
              realizedPnlUsd: pnl,
              realizedPnlSol: pnl / 100,
              entrySolPriceUsd: 100,
              closedAt: NOW - 3_600_000,
            }),
          ],
        }),
      );
    const shallow = base(-1);
    const deep = base(-20);
    // v2 decay reference is 3.5% worst depth (calibrated to the Fabriq snapshot).
    expect(shallow.dimensions.lossControl).toBeCloseTo(100 * Math.exp(-1 / 3.5), 1);
    expect(deep.dimensions.lossControl).toBeLessThan(20);
    expect(shallow.metrics.worstLossPctOfCapital).toBeCloseTo(1);
    expect(deep.metrics.worstLossPctOfCapital).toBeCloseTo(20);
  });
});

describe("prism report LP score diagnostic integration", () => {
  it("adds month-to-date SOL/USD diagnostics to the report, validates the envelope, and renders text", async () => {
    const layer = DbLive(":memory:");
    const report = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.savePosition(
            makePosition({
              poolAddress: "PoolReportA",
              positionId: "report-dec-a",
              positionPubKey: "report-dec-a",
              depositedUsd: 100,
              currentValueUsd: 100,
              entryPriceUsd: 150,
              entrySolPriceUsd: 100,
              timestamp: NOW - 48 * 3_600_000,
              realizedPnlUsd: 3,
              realizedPnlSol: 0.03,
              cumulativeFeesClaimedUsd: 4,
              closedAt: NOW - 24 * 3_600_000,
            }),
          );
          yield* db.savePosition(
            makePosition({
              poolAddress: "PoolReportB",
              positionId: "report-nov",
              positionPubKey: "report-nov",
              depositedUsd: 100,
              currentValueUsd: 100,
              entryPriceUsd: 150,
              entrySolPriceUsd: 100,
              timestamp: NOV_CLOSE - 24 * 3_600_000,
              realizedPnlUsd: 50,
              realizedPnlSol: 0.5,
              closedAt: NOV_CLOSE,
            }),
          );
          yield* db.savePosition(
            makePosition({
              poolAddress: "PoolReportC",
              positionId: "report-open",
              depositedUsd: 100,
              currentValueUsd: 100,
              entryPriceUsd: 150,
              entrySolPriceUsd: 100,
              timestamp: NOW - 3 * 3_600_000,
            }),
          );
          return yield* buildReportAnalytics({ db, nowMs: NOW });
        }),
        layer,
      ),
    );
    expect(report.lpScore.modelVersion).toBe(LP_SCORE_MODEL_VERSION);
    expect(report.lpScore.official).toBe(false);
    expect(report.lpScore.period.fromMs).toBe(MONTH_START);
    expect(report.lpScore.period.toMs).toBe(NOW);
    expect(report.lpScore.period.label).toBe("month-to-date-utc");
    expect(report.lpScore.sol.currency).toBe("sol");
    expect(report.lpScore.usd.currency).toBe("usd");
    expect(report.lpScore.sol.coverage.closedInPeriod).toBe(1);
    expect(report.lpScore.sol.coverage.scored).toBe(1);
    expect(report.lpScore.sol.coverage.excludedOpen).toBe(1);
    expect(report.lpScore.sol.coverage.excludedOutsidePeriod).toBe(1);
    expect(report.lpScore.sol.coverage.excludedRentUnaccounted).toBe(0);
    expect(report.lpScore.sol.coverage.coverageComplete).toBe(true);
    expect(report.lpScore.sol.coverage.incompleteSharePct).toBe(0);
    expect(report.lpScore.sol.metrics.netPnl).toBeCloseTo(0.03);
    // Trailing regime windows: the 7d window sees only the recent close, the
    // 30d window includes the November close too.
    expect(report.lpScore.windows.trailing7d.label).toBe("trailing-7d");
    expect(report.lpScore.windows.trailing7d.fromMs).toBe(NOW - 7 * 24 * 60 * 60 * 1000);
    expect(report.lpScore.windows.trailing7d.toMs).toBe(NOW);
    expect(report.lpScore.windows.trailing7d.sol.coverage.closedInPeriod).toBe(1);
    expect(report.lpScore.windows.trailing7d.usd.currency).toBe("usd");
    expect(report.lpScore.windows.trailing30d.label).toBe("trailing-30d");
    expect(report.lpScore.windows.trailing30d.sol.coverage.closedInPeriod).toBe(2);
    // November close is excluded from the month-to-date score but still in performance.
    expect(report.performance.closedTrades).toBe(2);
    // SAFETY: report is plain JSON serializable data; validate the frozen contract.
    const json = JSON.parse(JSON.stringify(report)) as JsonValue;
    expect(validateCliEnvelope("report", json)).toEqual({ ok: true, issues: [] });
    expect(report.lpScore.sol.status).not.toBe("insufficient_data");
    expect(report.lpScore.usd.coverage.scored).toBe(1);
    expect(report.lpScore.sol.coverage.excludedRentUnaccounted).toBe(0);
    expect(report.performance.quarantinedTrades).toBe(0);
  });

  it("excludes rent-unaccounted legacy closes and unknown deposits from report analytics", async () => {
    const layer = DbLive(":memory:");
    const report = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          const base = {
            poolAddress: "PoolGuardA",
            currentValueUsd: 100,
            entryPriceUsd: 150,
            entrySolPriceUsd: 100,
            timestamp: NOW - 4 * 3_600_000,
          } as const;
          yield* db.savePosition(
            makePosition({
              ...base,
              positionId: "rent-legacy",
              positionPubKey: "rent-legacy",
              depositedUsd: 100,
              closedAt: NOW - 3_600_000,
              realizedPnlUsd: 20,
              realizedPnlSol: 0.2,
              cumulativeFeesClaimedUsd: 2,
              entryOverheadUsd: null,
            }),
          );
          yield* db.savePosition(
            makePosition({
              ...base,
              positionId: "live-measured",
              positionPubKey: "live-measured",
              depositedUsd: 100,
              closedAt: NOW - 2_400_000,
              realizedPnlUsd: 5,
              realizedPnlSol: 0.05,
              cumulativeFeesClaimedUsd: 1,
              entryOverheadUsd: 2.96,
            }),
          );
          yield* db.savePosition(
            makePosition({
              ...base,
              positionId: "paper-legacy",
              positionPubKey: null,
              depositedUsd: 100,
              closedAt: NOW - 1_800_000,
              realizedPnlUsd: 3,
              realizedPnlSol: 0.03,
              entryOverheadUsd: null,
            }),
          );
          yield* db.savePosition(
            makePosition({
              ...base,
              positionId: "zero-deposit",
              depositedUsd: 0,
              closedAt: NOW - 1_200_000,
              realizedPnlUsd: 1,
              realizedPnlSol: 0.01,
            }),
          );
          return yield* buildReportAnalytics({ db, nowMs: NOW });
        }),
        layer,
      ),
    );
    for (const result of [report.lpScore.sol, report.lpScore.usd]) {
      expect(result.coverage.closedInPeriod).toBe(4);
      expect(result.coverage.scored).toBe(2);
      expect(result.coverage.excludedRentUnaccounted).toBe(1);
      expect(result.coverage.excludedIncomplete).toBe(1);
      expect(result.coverage.excludedDust).toBe(0);
      expect(result.coverage.coverageComplete).toBe(false);
      expect(result.coverage.incompleteSharePct).toBeCloseTo(50);
      expect(result.status).toBe("provisional");
    }
    // Report performance cohorts are trusted-only: the rent-unaccounted live
    // close and the zero-deposit backfill row stay out (their realized figures
    // are not trustworthy), while lp-score coverage still reports both as
    // exclusions above.
    expect(report.performance.closedTrades).toBe(2);
    expect(report.performance.pricedTrades).toBe(2);
    expect(report.performance.unpricedTrades).toBe(0);
    expect(report.performance.netRealizedPnlUsd).toBeCloseTo(8);
    // SAFETY: JSON.parse output is plain JSON data; the envelope validator checks its shape.
    const json = JSON.parse(JSON.stringify(report)) as JsonValue;
    expect(validateCliEnvelope("report", json)).toEqual({ ok: true, issues: [] });
    expect(report.lpScore.sol.status).toBe("provisional");
    expect(report.lpScore.usd.coverage.scored).toBe(2);
    expect(report.lpScore.usd.coverage.excludedRentUnaccounted).toBe(1);
    expect(report.performance.quarantinedTrades).toBe(0);
  });

  it("builds the same month-to-date block directly from positions", () => {
    const block = buildReportLpScore(
      [
        makePosition({
          positionId: "direct",
          depositedUsd: 100,
          realizedPnlUsd: 1,
          realizedPnlSol: 0.01,
          entrySolPriceUsd: 100,
          closedAt: NOW - 3_600_000,
        }),
      ],
      NOW,
    );
    expect(block.period.label).toBe("month-to-date-utc");
    expect(block.period.fromMs).toBe(MONTH_START);
    expect(block.sol.status).toBe("provisional");
    expect(block.usd.status).toBe("provisional");
    expect(block.sol.score).not.toBeNull();
    expect(block.usd.score).not.toBeNull();
    expect(block.windows.trailing7d.sol.coverage.closedInPeriod).toBe(1);
    expect(block.windows.trailing30d.usd.coverage.closedInPeriod).toBe(1);
    const empty = buildReportLpScore([], NOW);
    expect(empty.sol.status).toBe("insufficient_data");
    expect(empty.usd.status).toBe("insufficient_data");
    expect(empty.windows.trailing7d.sol.status).toBe("insufficient_data");
    expect(empty.windows.trailing30d.usd.status).toBe("insufficient_data");
    expect(empty.sol.score).toBeNull();
    expect(empty.usd.score).toBeNull();
  });

  it("prism report --json emits the additive lpScore block with the frozen contract", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-lp-score-cli-"));
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries({
      ...process.env,
      NO_COLOR: "1",
      HOME: home,
      PRISM_INSTALL_DIR: path.join(home, "install"),
      PRISM_CONFIG_DIR: path.join(home, ".config", "prism"),
      PRISM_DATA_DIR: path.join(home, ".local", "share", "prism"),
      SQLITE_DB_PATH: path.join(home, "prism.db"),
    })) {
      if (value !== undefined) env[key] = value;
    }
    const proc = Bun.spawn([process.execPath, CLI, "report", "--json"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(exitCode).toBe(0);
    // SAFETY: our own CLI's --json contract is one JSON document on stdout.
    const parsed = JSON.parse(stdout.trim()) as {
      lpScore?: { sol?: { status?: string }; usd?: { status?: string } };
    };
    expect(parsed.lpScore?.sol?.status).toBe("insufficient_data");
    expect(parsed.lpScore?.usd?.status).toBe("insufficient_data");
    // SAFETY: JSON.parse output is plain JSON data; the envelope validator checks its shape.
    expect(validateCliEnvelope("report", parsed as JsonValue)).toEqual({ ok: true, issues: [] });
  }, 60_000);
});
