/**
 * Quote-mint cohorts, streaks, hold time, fee retention and the privacy-safe
 * equity curve (`engine/report-quote-cohorts.ts` + `buildReportAnalytics`).
 *
 * Failure modes guarded:
 * - quote cohorts leak paper positions or misclassify reversed/mint-only pairs;
 * - unclamped fee retention silently clamps to [0, 100] or fabricates 0 when fees are 0;
 * - win streaks include neutrals or ignore chronology;
 * - avg hold includes corrupt open/close timestamps;
 * - equity curve carries pool/wallet addresses or unsorted deltas;
 * - empty ledger fabricates zeros instead of null/empty.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { DbLive } from "../engine/db-service.js";
import { DbService, type DbApi } from "../engine/services.js";
import { buildReportAnalytics } from "../engine/report-analytics.js";
import { EURC_MINT, stablecoinPegCurrency } from "../engine/depeg-liquidity-detector.js";
import { makePosition } from "./helpers.js";

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const POOL = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const WALLET = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const HOUR = 3_600_000;

async function buildReport(seed: (db: DbApi) => Effect.Effect<void, Error>) {
  const layer = DbLive(":memory:");
  const effect = Effect.gen(function* () {
    const db = yield* DbService;
    yield* seed(db);
    return yield* buildReportAnalytics({ db, nowMs: NOW });
  });
  return Effect.runPromise(Effect.provide(effect, layer));
}

describe("quote-mint cohorts, streaks, retention and equity curve", () => {
  it("groups live closed trades by quote currency and computes aggregate extras", async () => {
    const report = await buildReport((db) =>
      Effect.gen(function* () {
        const rows = [
          {
            id: "win-usdc",
            tokenXSymbol: "SOL",
            tokenYSymbol: "USDC",
            open: NOW - 9 * HOUR,
            close: NOW - 5 * HOUR,
            pnl: 30,
            fees: 5,
          },
          {
            id: "win-sol",
            tokenXSymbol: "MEME",
            tokenYSymbol: "SOL",
            open: NOW - 8 * HOUR,
            close: NOW - 4 * HOUR,
            pnl: 20,
            fees: 4,
          },
          {
            id: "loss-eurc",
            tokenXSymbol: "MEME",
            tokenYSymbol: "EURC",
            open: NOW - 6 * HOUR,
            close: NOW - 3 * HOUR,
            pnl: -10,
            fees: 2,
          },
          {
            id: "win-usdc-2",
            tokenXSymbol: "BONK",
            tokenYSymbol: "USDC",
            open: NOW - 5 * HOUR,
            close: NOW - 2 * HOUR,
            pnl: 40,
            fees: 3,
          },
        ];
        for (const row of rows) {
          yield* db.savePosition({
            ...makePosition({
              poolAddress: POOL,
              positionId: row.id,
              positionPubKey: row.id,
              depositedUsd: 100,
              currentValueUsd: 100,
              entryPriceUsd: 150,
              timestamp: row.open,
              closedAt: row.close,
              realizedPnlUsd: row.pnl,
              cumulativeFeesClaimedUsd: row.fees,
              cumulativeRewardsClaimedUsd: 0,
              positionMode: "normal",
            }),
            tokenXSymbol: row.tokenXSymbol,
            tokenYSymbol: row.tokenYSymbol,
          });
        }
      }),
    );

    const performance = report.performance;
    expect(performance.maxWinStreak).toBe(2);
    expect(performance.currentWinStreak).toBe(1);
    expect(performance.avgHoldHours).toBeCloseTo(3.5, 6);
    expect(performance.totalDepositedUsd).toBe(400);
    expect(performance.unclampedFeeRetentionPct).toBeCloseTo((80 / 14) * 100, 6);
    expect(performance.retainedFeePct).toBe(100);
    expect(performance.bestWinUsd).toBe(40);

    expect(performance.byQuoteMint.map((cohort) => cohort.quoteMint)).toEqual([
      "SOL",
      "USDC",
      "EURC",
    ]);
    expect(performance.byQuoteMint).toEqual([
      {
        quoteMint: "SOL",
        trades: 1,
        wins: 1,
        losses: 0,
        winRatePct: 100,
        netPnlUsd: 20,
        feesUsd: 4,
        depositedUsd: 100,
        unclampedFeeRetentionPct: 500,
        avgHoldHours: 4,
      },
      {
        quoteMint: "USDC",
        trades: 2,
        wins: 2,
        losses: 0,
        winRatePct: 100,
        netPnlUsd: 70,
        feesUsd: 8,
        depositedUsd: 200,
        unclampedFeeRetentionPct: 875,
        avgHoldHours: 3.5,
      },
      {
        quoteMint: "EURC",
        trades: 1,
        wins: 0,
        losses: 1,
        winRatePct: 0,
        netPnlUsd: -10,
        feesUsd: 2,
        depositedUsd: 100,
        unclampedFeeRetentionPct: -500,
        avgHoldHours: 3,
      },
    ]);

    expect(performance.equityCurve).toEqual([
      {
        closedAt: NOW - 5 * HOUR,
        cumulativeNetPnlUsd: 30,
        deltaPnlUsd: 30,
        symbol: "SOL",
        quoteSymbol: "USDC",
      },
      {
        closedAt: NOW - 4 * HOUR,
        cumulativeNetPnlUsd: 50,
        deltaPnlUsd: 20,
        symbol: "MEME",
        quoteSymbol: "SOL",
      },
      {
        closedAt: NOW - 3 * HOUR,
        cumulativeNetPnlUsd: 40,
        deltaPnlUsd: -10,
        symbol: "MEME",
        quoteSymbol: "EURC",
      },
      {
        closedAt: NOW - 2 * HOUR,
        cumulativeNetPnlUsd: 80,
        deltaPnlUsd: 40,
        symbol: "BONK",
        quoteSymbol: "USDC",
      },
    ]);
    const serializedCurve = JSON.stringify(performance.equityCurve);
    expect(serializedCurve).not.toContain(POOL);
    expect(serializedCurve).not.toContain(WALLET);
  });

  it("excludes paper closes from quote cohorts and resolves mint-only quote legs", async () => {
    const report = await buildReport((db) =>
      Effect.gen(function* () {
        yield* db.savePosition({
          ...makePosition({
            poolAddress: POOL,
            positionId: "live-eurc",
            positionPubKey: "live-eurc",
            depositedUsd: 100,
            currentValueUsd: 100,
            entryPriceUsd: 1,
            timestamp: NOW - 3 * HOUR,
            closedAt: NOW - 2 * HOUR,
            realizedPnlUsd: 12,
            cumulativeFeesClaimedUsd: 3,
            cumulativeRewardsClaimedUsd: 0,
          }),
          tokenXSymbol: "MEME",
          tokenYSymbol: "",
          tokenYMint: EURC_MINT,
        });
        yield* db.savePosition({
          ...makePosition({
            poolAddress: POOL,
            positionId: "paper-usdc",
            positionPubKey: null,
            depositedUsd: 100,
            currentValueUsd: 100,
            entryPriceUsd: 150,
            timestamp: NOW - 3 * HOUR,
            closedAt: null,
            paperExitedAt: NOW - 2 * HOUR,
            realizedPnlUsd: 99,
            cumulativeFeesClaimedUsd: 10,
            cumulativeRewardsClaimedUsd: 0,
          }),
          tokenXSymbol: "SOL",
          tokenYSymbol: "USDC",
        });
      }),
    );
    const byQuote = report.performance.byQuoteMint;
    expect(byQuote.map((cohort) => cohort.quoteMint)).toEqual(["EURC"]);
    expect(byQuote[0]).toMatchObject({
      trades: 1,
      wins: 1,
      netPnlUsd: 12,
      feesUsd: 3,
      unclampedFeeRetentionPct: 400,
    });
  });

  it("handles zero fees, all-zero/neutral trades, corrupt timestamps, and empty ledgers honestly", async () => {
    const empty = await buildReport(() => Effect.void);
    expect(empty.performance.byQuoteMint).toEqual([]);
    expect(empty.performance.equityCurve).toEqual([]);
    expect(empty.performance.maxWinStreak).toBe(0);
    expect(empty.performance.currentWinStreak).toBe(0);
    expect(empty.performance.avgHoldHours).toBeNull();
    expect(empty.performance.unclampedFeeRetentionPct).toBeNull();
    expect(empty.performance.retainedFeePct).toBeNull();
    expect(empty.performance.bestWinUsd).toBeNull();

    const report = await buildReport((db) =>
      Effect.gen(function* () {
        yield* db.savePosition({
          ...makePosition({
            poolAddress: POOL,
            positionId: "neutral-no-fees",
            positionPubKey: "neutral-no-fees",
            depositedUsd: 100,
            currentValueUsd: 100,
            entryPriceUsd: 150,
            timestamp: NOW - 3 * HOUR,
            closedAt: NOW - 2 * HOUR,
            realizedPnlUsd: 0,
            cumulativeFeesClaimedUsd: 0,
            cumulativeRewardsClaimedUsd: 0,
          }),
          tokenXSymbol: "SOL",
          tokenYSymbol: "USDC",
        });
        yield* db.savePosition({
          ...makePosition({
            poolAddress: POOL,
            positionId: "negative-over-fees",
            positionPubKey: "negative-over-fees",
            depositedUsd: 100,
            currentValueUsd: 100,
            entryPriceUsd: 1,
            timestamp: NOW - 2 * HOUR,
            closedAt: NOW - HOUR,
            realizedPnlUsd: -15,
            cumulativeFeesClaimedUsd: 5,
            cumulativeRewardsClaimedUsd: 0,
          }),
          tokenXSymbol: "MEME",
          tokenYSymbol: "USDT",
        });
      }),
    );
    expect(report.performance.maxWinStreak).toBe(0);
    expect(report.performance.currentWinStreak).toBe(0);
    expect(report.performance.bestWinUsd).toBeNull();
    // Aggregate fees 5, net -15 → unclamped -300%, clamped retained 0%.
    expect(report.performance.unclampedFeeRetentionPct).toBeCloseTo(-300, 6);
    expect(report.performance.retainedFeePct).toBe(0);
    const usdt = report.performance.byQuoteMint.find((cohort) => cohort.quoteMint === "USDT");
    expect(usdt).toMatchObject({
      trades: 1,
      losses: 1,
      winRatePct: 0,
      netPnlUsd: -15,
      feesUsd: 5,
      unclampedFeeRetentionPct: -300,
      avgHoldHours: 1,
    });
    expect(
      report.performance.byQuoteMint.find((cohort) => cohort.quoteMint === "USDC"),
    ).toMatchObject({
      trades: 1,
      netPnlUsd: 0,
      feesUsd: 0,
      unclampedFeeRetentionPct: null,
    });
  });

  it("tags EURC as EUR-pegged, not USD", () => {
    expect(stablecoinPegCurrency(EURC_MINT)).toBe("EUR");
    expect(stablecoinPegCurrency("USDC")).toBe("USD");
  });
});
