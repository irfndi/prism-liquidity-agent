/**
 * v0.8 report surfaces: analytics block + ASCII charts + CLI/MCP wiring.
 *
 * Failure modes enumerated before the code:
 * - a horizon with no snapshot at/after the target time must stay UNKNOWN
 *   (count 0, null stats), never interpolated;
 * - an exit markout must be anchored to the price the position actually exited
 *   at (the snapshot around `closedAt`), never to the entry price — measuring
 *   a post-exit move from the entry price double-counts the position's own
 *   gain and flips the sign of the result;
 * - a close with no snapshot near `closedAt` must stay UNKNOWN rather than
 *   falling back to a stale/entry price;
 * - unpriced closes must not enter capital-time or the daily heatmap;
 * - the Meteora Data API block must carry `meteora-datapi-gross` and never be
 *   mistaken for net realized PnL (it stays unavailable unless requested);
 * - `prism report --json` must emit one parseable JSON document with the same
 *   provenance contract (real CLI subprocess, isolated DB).
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { Effect } from "effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import type { PoolSnapshot } from "../engine/types.js";
import { buildReportAnalytics, type ReportAnalytics } from "../engine/report-analytics.js";
import { binPriceFromSnapshot } from "../engine/cycle/position-mark.js";
import {
  REPORT_CLOSE_PRICE_MAX_GAP_MS,
  REPORT_MAX_OPEN_POSITIONS,
} from "../engine/report-limits.js";
import { formatReportText } from "../cli/report.js";
import { formatHistoryCharts } from "../cli/portfolio.js";
import { makeBinArray, makePosition } from "./helpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const POOL = "PoolV08Report1111111111111111111111111111111111";
const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
const ENTRY_OPENED_AT = NOW - 6 * 3_600_000;
const ENTRY_CLOSED_AT = NOW - 26 * 3_600_000;

function snapshot(atMs: number, currentPrice: number, poolAddress = POOL): PoolSnapshot {
  return {
    poolAddress,
    timestamp: atMs,
    activeBinId: 5000,
    tvlUsd: 100_000,
    volume24hUsd: 50_000,
    fees24hUsd: 500,
    apr: 100,
    currentPrice,
    binStep: 10,
    tokenXSymbol: "SOL",
    tokenYSymbol: "MEME",
    statsSource: "datapi",
    binArray: makeBinArray(),
  };
}

/** Seed the in-memory ledger and build the analytics report in one layer. */
function seedAndBuildReport(): Promise<ReportAnalytics> {
  const layer = DbLive(":memory:");
  const effect = Effect.gen(function* () {
    const db = yield* DbService;
    yield* db.savePosition(
      makePosition({
        poolAddress: POOL,
        positionId: "report-open",
        depositedUsd: 100,
        currentValueUsd: 101,
        entryPriceUsd: 150,
        timestamp: ENTRY_OPENED_AT,
        lowerBinId: 4990,
        upperBinId: 5010,
      }),
    );
    yield* db.savePosition(
      makePosition({
        poolAddress: POOL,
        positionId: "report-closed",
        positionPubKey: "report-closed",
        depositedUsd: 100,
        currentValueUsd: 100,
        entryPriceUsd: 150,
        timestamp: ENTRY_CLOSED_AT,
        entrySolPriceUsd: 100,
        realizedPnlUsd: 4,
        realizedPnlSol: 0.02,
        closedAt: NOW - 24 * 3_600_000,
      }),
    );
    // Markouts: observations after the closed row's entry, one per horizon
    // bucket (15m → +20m, 1h → +70m, 4h → +250m).
    for (const [minutes, price] of [
      [20, 153],
      [70, 156],
      [250, 159],
    ] as const) {
      yield* db.saveSnapshot(snapshot(ENTRY_CLOSED_AT + minutes * 60_000, price));
    }
    return yield* buildReportAnalytics({ db, nowMs: NOW });
  });
  return Effect.runPromise(Effect.provide(effect, layer));
}

describe("report analytics (seeded ledger)", () => {
  it("summarizes markouts, capital-time, and charts with honest unknowns", async () => {
    const report = await seedAndBuildReport();
    const entryCohort = report.markouts.entryCohorts.find((cohort) => cohort.cohort === "normal");
    expect(entryCohort).toBeDefined();
    const byKey = new Map(entryCohort!.horizons.map((horizon) => [horizon.key, horizon.stats]));
    // Markouts are measured on CLOSED positions (the row whose PnL the report
    // can attribute), so one row contributes: 15m resolves to the +20m print
    // (+2%), 1h to +70m (+4%), 4h to +250m (+6%). No snapshot exists beyond
    // 4h, so nothing is invented.
    expect(byKey.get("15m")?.count).toBe(1);
    expect(byKey.get("15m")?.meanPct).toBeCloseTo(2);
    expect(byKey.get("1h")?.meanPct).toBeCloseTo(4);
    expect(byKey.get("4h")?.meanPct).toBeCloseTo(6);
    // Exit markout is sign-adjusted AND anchored to the close-time price: the
    // close sits at ENTRY+2h, so the nearest observation at/before it is the
    // +70m print (156). The next print (159) is +1.92% from 156 — not +6% from
    // the 150 entry price — and the sign flips because the position sold.
    expect(report.markouts.exitRows).toBe(1);
    expect(report.markouts.exitCohorts[0]?.horizons[0]?.stats.meanPct).toBeCloseTo(-1.923, 3);
    expect(report.capitalTime.capitalDays).not.toBeNull();
    expect(report.capitalTime.totalPnlUsd).toBeCloseTo(4);
    expect(report.capitalTime.totalIntervals).toBe(1);
    expect(report.capitalTime.pricedIntervalsUsd).toBe(1);
    expect(report.capitalTime.pricedIntervalsSol).toBe(1);
    expect(report.charts.pnlSparkline.length).toBeGreaterThan(0);
    // Heatmap rows are labeled by their Monday-first ISO week start.
    expect(report.charts.dailyHeatmap).toContain("2026-12-14");
    expect(report.charts.positionRangeBars.some((bar) => bar.poolAddress === POOL)).toBe(true);
    expect(report.meteoraHistory.available).toBe(false);
    expect(report.meteoraHistory.provenance).toBe("meteora-datapi-gross");
  });

  it("reports the pools the snapshot-pool cap omitted (no silent truncation)", async () => {
    // Regression (discussion r4989677283): the markout read is capped at 40
    // pools, but the report used to say nothing about the omission — a cohort
    // over a subset of the ledger read as complete.
    const layer = DbLive(":memory:");
    const poolCount = 45;
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      for (let index = 0; index < poolCount; index += 1) {
        const poolAddress = `PoolCoverage${String(index).padStart(3, "0")}`;
        const closedAt = NOW - 24 * 3_600_000 + index * 60_000;
        yield* db.savePosition(
          makePosition({
            poolAddress,
            positionId: `coverage-${index}`,
            positionPubKey: `coverage-${index}`,
            depositedUsd: 100,
            currentValueUsd: 100,
            entryPriceUsd: 150,
            timestamp: NOW - 30 * 3_600_000,
            realizedPnlUsd: 1,
            closedAt,
          }),
        );
        yield* db.saveSnapshot(snapshot(NOW - 30 * 3_600_000 + 20 * 60_000, 153, poolAddress));
      }
      return yield* buildReportAnalytics({ db, nowMs: NOW });
    });
    const report = await Effect.runPromise(Effect.provide(effect, layer));
    expect(report.markouts.coverage.indexedPools).toBe(40);
    expect(report.markouts.coverage.omittedPools).toBe(poolCount - 40);
    expect(report.markouts.coverage.omittedClosedPositions).toBe(poolCount - 40);
    expect(report.markouts.coverage.omittedOpenPositions).toBe(0);
    expect(report.markouts.coverage.maxPools).toBe(40);
    expect(report.markouts.coverage.complete).toBe(false);
    // Indexed pools still contribute markouts; omitted ones are absent by design.
    expect(report.markouts.entryRows).toBe(40);
    const text = formatReportText(report);
    expect(text).toContain("coverage: 40/45 eligible pools indexed");
    expect(text).toContain("5 omitted by the 40-pool cap");
    expect(text).toContain("5 closed positions");
  });

  it("counts open positions omitted by the render cap in coverage", async () => {
    // Regression (discussion r4989862940): the open population was sliced to
    // the render cap BEFORE coverage was computed, so the report claimed
    // complete coverage while the range-bar block omitted positions. The cap is
    // a RENDER bound: open positions never enter the closed cohorts, so the
    // coverage line must not claim cohort truncation (r4990058685).
    const layer = DbLive(":memory:");
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      for (let index = 0; index <= REPORT_MAX_OPEN_POSITIONS; index += 1) {
        yield* db.savePosition(
          makePosition({
            poolAddress: POOL,
            positionId: `open-cap-${index}`,
            depositedUsd: 10,
            currentValueUsd: 10,
            entryPriceUsd: 150,
            timestamp: ENTRY_OPENED_AT,
            lowerBinId: 4990,
            upperBinId: 5010,
          }),
        );
      }
      return yield* buildReportAnalytics({ db, nowMs: NOW });
    });
    const report = await Effect.runPromise(Effect.provide(effect, layer));
    expect(report.markouts.coverage.indexedPools).toBe(1);
    expect(report.markouts.coverage.omittedOpenPositions).toBe(0);
    expect(report.markouts.coverage.rangeCapOmittedOpenPositions).toBe(1);
    expect(report.markouts.coverage.maxOpenPositions).toBe(REPORT_MAX_OPEN_POSITIONS);
    expect(report.markouts.coverage.complete).toBe(false);
    const text = formatReportText(report);
    expect(text).toContain("1 open position beyond the 100-position range-bar render cap");
    expect(text).toContain("range bars only — no closed positions omitted by the pool cap");
    expect(text).not.toContain("cohort summaries understate");
  });

  it("does not claim closed cohorts are complete when retention dropped a close baseline", async () => {
    // Regression (discussion r4990206884): the assurance claimed "closed
    // cohorts are complete", but the pool cap is the only omission coverage can
    // prove. Snapshot retention can discard a close baseline, silently leaving
    // that exit out of the cohort while `omittedClosedPositions` stays 0.
    const layer = DbLive(":memory:");
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      // A close inside the lookback window with NO stored snapshots at all:
      // retention discarded the only baseline, so the cohort cannot measure it.
      yield* db.savePosition(
        makePosition({
          poolAddress: POOL,
          positionId: "retention-closed",
          positionPubKey: "retention-closed",
          depositedUsd: 10,
          currentValueUsd: 10,
          entryPriceUsd: 150,
          timestamp: NOW - 2 * 3_600_000,
          realizedPnlUsd: 1,
          closedAt: NOW - 3_600_000,
        }),
      );
      // Force the coverage line to render without a CLOSED omission: the
      // range-bar render cap only drops open positions.
      for (let index = 0; index <= REPORT_MAX_OPEN_POSITIONS; index += 1) {
        yield* db.savePosition(
          makePosition({
            poolAddress: POOL,
            positionId: `retention-open-${index}`,
            depositedUsd: 10,
            currentValueUsd: 10,
            entryPriceUsd: 150,
            timestamp: ENTRY_OPENED_AT,
            lowerBinId: 4990,
            upperBinId: 5010,
          }),
        );
      }
      return yield* buildReportAnalytics({ db, nowMs: NOW });
    });
    const report = await Effect.runPromise(Effect.provide(effect, layer));
    expect(report.markouts.coverage.omittedClosedPositions).toBe(0);
    expect(report.markouts.coverage.complete).toBe(false);
    const text = formatReportText(report);
    expect(text).toContain("no closed positions omitted by the pool cap");
    expect(text).not.toContain("closed cohorts are complete");
  });

  it("keeps a close-price baseline that sits just before the lookback window", async () => {
    // Regression (discussion r4989862943): a close just inside the window can
    // be anchored by a print just OUTSIDE it. Trimming that print made the
    // post-close fallback measure from a later baseline (−10% instead of −21%).
    const layer = DbLive(":memory:");
    const windowStart = NOW - 7 * 24 * 3_600_000;
    const closedAt = windowStart + 60_000;
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      const closePool = "PoolV08ReportClose1111111111111111111111111";
      yield* db.savePosition(
        makePosition({
          poolAddress: closePool,
          positionId: "close-baseline",
          positionPubKey: "close-baseline",
          depositedUsd: 100,
          currentValueUsd: 100,
          entryPriceUsd: 100,
          timestamp: closedAt - 3_600_000,
          closedAt,
          realizedPnlUsd: 0,
        }),
      );
      // The only baseline the close describes sits one minute BEFORE the window.
      yield* db.saveSnapshot(snapshot(windowStart - 60_000, 100, closePool));
      yield* db.saveSnapshot(snapshot(closedAt + 60_000, 110, closePool));
      yield* db.saveSnapshot(snapshot(closedAt + 16 * 60_000, 121, closePool));
      return yield* buildReportAnalytics({ db, nowMs: NOW });
    });
    const report = await Effect.runPromise(Effect.provide(effect, layer));
    const exitCohort = report.markouts.exitCohorts.find((cohort) => cohort.cohort === "normal");
    expect(exitCohort).toBeDefined();
    const fifteen = exitCohort!.horizons.find((horizon) => horizon.key === "15m");
    expect(fifteen?.stats.count).toBe(1);
    // (121 / 100 − 1) with the exit sign flip.
    expect(fifteen?.stats.meanPct).toBeCloseTo(-21);
    // Reference eligibility is unchanged: the entry sits before the window.
    expect(report.markouts.entryRows).toBe(0);
  });

  it("marks coverage complete when every eligible pool is indexed", async () => {
    const report = await seedAndBuildReport();
    expect(report.markouts.coverage.omittedPools).toBe(0);
    expect(report.markouts.coverage.complete).toBe(true);
    expect(formatReportText(report)).not.toContain("coverage:");
  });

  it("renders charts only on request and always labels gross history", async () => {
    const report = await seedAndBuildReport();
    const plain = formatReportText(report);
    expect(plain).toContain("Markouts");
    expect(plain).toContain("Capital-time");
    expect(plain).not.toContain("PnL sparkline");
    expect(plain).toContain("meteora-datapi-gross");
    const charts = formatReportText(report, { charts: true });
    expect(charts).toContain("PnL sparkline");
    expect(charts).toContain("Position range bars");
  });

  it("derives bin prices geometrically for the range bar", () => {
    const atActive = binPriceFromSnapshot(
      { currentPrice: 150, activeBinId: 5000, binStep: 10 },
      5000,
    );
    expect(atActive).toBeCloseTo(150);
    const higher = binPriceFromSnapshot(
      { currentPrice: 150, activeBinId: 5000, binStep: 10 },
      5100,
    );
    expect(higher!).toBeGreaterThan(150);
    expect(binPriceFromSnapshot({ currentPrice: 0, activeBinId: 5000, binStep: 10 }, 5000)).toBe(
      null,
    );
  });
});

describe("exit markout anchoring (close-time price)", () => {
  const CLOSE_POOL = "PoolV08CloseMarkout1111111111111111111111111";

  async function buildCloseReport(input: {
    readonly closedAt: number;
    readonly snapshots: ReadonlyArray<readonly [number, number]>;
  }): Promise<ReportAnalytics> {
    const layer = DbLive(":memory:");
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          poolAddress: CLOSE_POOL,
          positionId: "close-markout",
          positionPubKey: "close-markout",
          depositedUsd: 100,
          currentValueUsd: 100,
          entryPriceUsd: 150,
          timestamp: NOW - 8 * 3_600_000,
          closedAt: input.closedAt,
          realizedPnlUsd: 6,
        }),
      );
      for (const [atMs, price] of input.snapshots) {
        yield* db.saveSnapshot(snapshot(atMs, price, CLOSE_POOL));
      }
      return yield* buildReportAnalytics({ db, nowMs: NOW });
    });
    return Effect.runPromise(Effect.provide(effect, layer));
  }

  it("measures the post-exit move from the exit price, at the exit time", async () => {
    const closedAt = NOW - 2 * 3_600_000;
    const report = await buildCloseReport({
      closedAt,
      snapshots: [
        [closedAt - 5 * 60_000, 156], // close-time observation
        [closedAt + 12 * 60_000, 159], // before the 15m horizon — must not qualify
        [closedAt + 20 * 60_000, 159.4], // first print at/after close + 15m
      ],
    });
    expect(report.markouts.exitRows).toBe(1);
    const horizon = report.markouts.exitCohorts[0]?.horizons[0];
    // (159.4 − 156) / 156 = +2.18% from the EXIT price, sign-flipped because
    // the position sold. Anchoring on the 150 entry price would report −6.3%.
    expect(horizon?.stats.count).toBe(1);
    expect(horizon?.stats.meanPct).toBeCloseTo(-2.179, 3);
    expect(report.markouts.exitCohorts[0]?.horizons[2]?.stats.count).toBe(0);
  });

  it("falls forward to the first observation after the close when none precedes it", async () => {
    const closedAt = NOW - 2 * 3_600_000;
    const report = await buildCloseReport({
      closedAt,
      snapshots: [
        [closedAt + 30 * 60_000, 157],
        [closedAt + 2 * 3_600_000, 160],
      ],
    });
    expect(report.markouts.exitRows).toBe(1);
    // 15m resolves to the close+30m print itself (flat from the exit price),
    // and 1h to close+2h: (160 − 157) / 157 = +1.91% → −1.91%.
    expect(report.markouts.exitCohorts[0]?.horizons[0]?.stats.meanPct).toBeCloseTo(-0, 6);
    expect(report.markouts.exitCohorts[0]?.horizons[1]?.stats.meanPct).toBeCloseTo(-1.911, 3);
  });

  it("leaves the exit markout unknown when no observation sits near the close", async () => {
    const closedAt = NOW - 2 * 3_600_000;
    const report = await buildCloseReport({
      closedAt,
      snapshots: [[closedAt - REPORT_CLOSE_PRICE_MAX_GAP_MS - 60_000, 140]],
    });
    // The only observation precedes the close by more than the allowed gap, so
    // there is no price that describes the exit: the row stays UNKNOWN instead
    // of falling back to the entry price.
    expect(report.markouts.exitRows).toBe(0);
    expect(report.markouts.entryRows).toBe(1);
  });

  it("never re-bases the exit price on a later print when retention discarded the close", async () => {
    // 2,001 snapshots: the close−1m print is the OLDEST and is trimmed by the
    // per-pool history cap. Falling forward to close+1m would measure the 15m
    // move from $110 (−10%) instead of the retained-baseline truth, so the
    // row must stay UNKNOWN.
    const closedAt = NOW - 2 * 3_600_000;
    const snapshots: Array<readonly [number, number]> = [
      [closedAt - 60_000, 100], // discarded by retention (the real baseline)
      [closedAt + 60_000, 110], // replacement the old code used
      [closedAt + 16 * 60_000, 121], // first print at/after close + 15m
    ];
    for (let index = 3; index <= 2_000; index += 1) {
      snapshots.push([closedAt + 20 * 60_000 + index * 1_000, 121]);
    }
    const report = await buildCloseReport({ closedAt, snapshots });
    expect(report.markouts.exitRows).toBe(0);
    expect(report.markouts.entryRows).toBe(1);
  });
});

describe("portfolio history charts", () => {
  it("renders a sparkline and heatmap from priced closes only", () => {
    const closed = [
      makePosition({
        poolAddress: POOL,
        positionPubKey: "p1",
        closedAt: Date.now() - 86_400_000,
        realizedPnlUsd: 3,
      }),
      makePosition({
        poolAddress: POOL,
        positionPubKey: "p2",
        closedAt: Date.now() - 2 * 86_400_000,
        realizedPnlUsd: -1,
      }),
      makePosition({
        poolAddress: POOL,
        positionPubKey: "p3",
        closedAt: Date.now() - 3 * 86_400_000,
        realizedPnlUsd: null,
      }),
    ];
    const charts = formatHistoryCharts(closed, 30);
    expect(charts).toContain("PnL sparkline");
    expect(charts).toContain("Daily heatmap");
    expect(charts.split("\n").length).toBeGreaterThan(3);
  });
});

describe("priced cohort analytics", () => {
  it("reports per-lane priced breakdown, unpriced counts, and first-EXIT modeled costs", async () => {
    const layer = DbLive(":memory:");
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      const openedAt = NOW - 12 * 3_600_000;
      const seed = (overrides: Parameters<typeof makePosition>[0]) =>
        db.savePosition(
          makePosition({
            poolAddress: POOL,
            currentValueUsd: 100,
            entryPriceUsd: 150,
            entrySolPriceUsd: 100,
            timestamp: openedAt,
            ...overrides,
          }),
        );
      yield* seed({
        positionId: "lane-launch-win",
        positionPubKey: "lane-launch-win",
        positionMode: "launch",
        depositedUsd: 100,
        closedAt: NOW - 3 * 3_600_000,
        realizedPnlUsd: 20,
        realizedPnlSol: 0.2,
        cumulativeFeesClaimedUsd: 3,
        cumulativeRewardsClaimedUsd: 1,
      });
      yield* seed({
        positionId: "lane-launch-unpriced",
        positionPubKey: "lane-launch-unpriced",
        positionMode: "launch",
        depositedUsd: 50,
        closedAt: NOW - 2.5 * 3_600_000,
        realizedPnlUsd: null,
        realizedPnlSol: 0.05,
        cumulativeFeesClaimedUsd: 6,
        cumulativeRewardsClaimedUsd: 2,
      });
      yield* seed({
        positionId: "lane-normal-loss",
        positionPubKey: "lane-normal-loss",
        positionMode: "normal",
        depositedUsd: 100,
        closedAt: NOW - 2 * 3_600_000,
        realizedPnlUsd: -10,
        realizedPnlSol: -0.1,
        cumulativeFeesClaimedUsd: 2,
        cumulativeRewardsClaimedUsd: 0,
      });
      yield* seed({
        positionId: "lane-normal-neutral",
        positionPubKey: "lane-normal-neutral",
        positionMode: "normal",
        depositedUsd: 50,
        closedAt: NOW - 1.5 * 3_600_000,
        realizedPnlUsd: 0,
        realizedPnlSol: 0,
        cumulativeFeesClaimedUsd: 0,
        cumulativeRewardsClaimedUsd: 0,
      });
      yield* seed({
        positionId: "lane-normal-unpriced",
        positionPubKey: "lane-normal-unpriced",
        positionMode: "normal",
        depositedUsd: 40,
        closedAt: NOW - 3_600_000,
        realizedPnlUsd: null,
        realizedPnlSol: null,
        cumulativeFeesClaimedUsd: 7,
        cumulativeRewardsClaimedUsd: 5,
      });
      yield* seed({
        positionId: "lane-fallen-unpriced",
        positionPubKey: "lane-fallen-unpriced",
        positionMode: "fallen-angel",
        depositedUsd: 30,
        closedAt: NOW - 1_800_000,
        realizedPnlUsd: null,
        realizedPnlSol: null,
        cumulativeFeesClaimedUsd: 4,
        cumulativeRewardsClaimedUsd: 4,
      });
      yield* db.savePositionEvent({
        id: "exit-launch-first",
        poolAddress: POOL,
        positionPubKey: "lane-launch-win",
        positionId: "lane-launch-win",
        event: "EXIT",
        valueUsd: 120,
        feesUsd: 0,
        price: 150,
        metadata: { modeledCostsUsd: 1.25 },
        createdAt: NOW - 2.9 * 3_600_000,
      });
      yield* db.savePositionEvent({
        id: "exit-launch-second",
        poolAddress: POOL,
        positionPubKey: "lane-launch-win",
        positionId: "lane-launch-win",
        event: "EXIT",
        valueUsd: 120,
        feesUsd: 0,
        price: 150,
        metadata: { modeledCostsUsd: 9.99 },
        createdAt: NOW - 2.8 * 3_600_000,
      });
      yield* db.savePositionEvent({
        id: "exit-launch-unpriced",
        poolAddress: POOL,
        positionPubKey: "lane-launch-unpriced",
        positionId: "lane-launch-unpriced",
        event: "EXIT",
        valueUsd: 50,
        feesUsd: 0,
        price: 150,
        metadata: { modeledCostsUsd: 5 },
        createdAt: NOW - 2.4 * 3_600_000,
      });
      yield* db.savePositionEvent({
        id: "exit-normal-first",
        poolAddress: POOL,
        positionPubKey: "lane-normal-loss",
        positionId: "lane-normal-loss",
        event: "EXIT",
        valueUsd: 90,
        feesUsd: 0,
        price: 150,
        metadata: { modeledCostsUsd: 0.75 },
        createdAt: NOW - 1.9 * 3_600_000,
      });
      yield* db.savePositionEvent({
        id: "exit-normal-second",
        poolAddress: POOL,
        positionPubKey: "lane-normal-loss",
        positionId: "lane-normal-loss",
        event: "EXIT",
        valueUsd: 90,
        feesUsd: 0,
        price: 150,
        metadata: { modeledCostsUsd: 9.99 },
        createdAt: NOW - 1.8 * 3_600_000,
      });
      return yield* buildReportAnalytics({ db, nowMs: NOW });
    });
    const report = await Effect.runPromise(Effect.provide(effect, layer));
    expect(report.capitalTime.totalIntervals).toBe(6);
    expect(report.capitalTime.pricedIntervalsUsd).toBe(3);
    expect(report.capitalTime.pricedIntervalsSol).toBe(4);
    expect(report.performance).toMatchObject({
      closedTrades: 6,
      pricedTrades: 3,
      unpricedTrades: 3,
      wins: 1,
      losses: 1,
      neutrals: 1,
      grossProfitUsd: 20,
      grossLossUsd: 10,
      totalDepositedUsd: 250,
      netRealizedPnlUsd: 10,
      solPricedTrades: 4,
      solBasisTrades: 4,
      claimedFeesUsd: 5,
      claimedRewardsUsd: 1,
      netIlAdjustedPnlUsd: 4,
      topLane: "normal",
    });
    expect(report.performance.netRealizedPnlSol).toBeCloseTo(0.15);
    const lanes = new Map(report.performance.byLane.map((lane) => [lane.lane, lane]));
    expect([...lanes.keys()]).toEqual(["fallen-angel", "launch", "normal"]);
    expect(lanes.get("launch")).toEqual({
      lane: "launch",
      closedTrades: 2,
      pricedTrades: 1,
      unpricedTrades: 1,
      wins: 1,
      losses: 0,
      neutrals: 0,
      solPricedTrades: 2,
      netRealizedPnlUsd: 20,
      netRealizedPnlSol: 0.25,
      totalDepositedUsd: 100,
      avgTicketUsd: 100,
      claimedFeesUsd: 3,
      claimedRewardsUsd: 1,
      liquidityPnlUsd: 16,
      retainedFeePct: 100,
      modeledCloseCostsUsd: 1.25,
      modeledCloseCostsTrades: 1,
    });
    expect(lanes.get("normal")).toEqual({
      lane: "normal",
      closedTrades: 3,
      pricedTrades: 2,
      unpricedTrades: 1,
      wins: 0,
      losses: 1,
      neutrals: 1,
      solPricedTrades: 2,
      netRealizedPnlUsd: -10,
      netRealizedPnlSol: -0.1,
      totalDepositedUsd: 150,
      avgTicketUsd: 75,
      claimedFeesUsd: 2,
      claimedRewardsUsd: 0,
      liquidityPnlUsd: -12,
      retainedFeePct: 0,
      modeledCloseCostsUsd: 0.75,
      modeledCloseCostsTrades: 1,
    });
    expect(lanes.get("fallen-angel")).toEqual({
      lane: "fallen-angel",
      closedTrades: 1,
      pricedTrades: 0,
      unpricedTrades: 1,
      wins: 0,
      losses: 0,
      neutrals: 0,
      solPricedTrades: 0,
      netRealizedPnlUsd: null,
      netRealizedPnlSol: null,
      totalDepositedUsd: 0,
      avgTicketUsd: null,
      claimedFeesUsd: 0,
      claimedRewardsUsd: 0,
      liquidityPnlUsd: null,
      retainedFeePct: null,
      modeledCloseCostsUsd: 0,
      modeledCloseCostsTrades: 0,
    });
  });
});

describe("report aggregates over the full closed ledger", () => {
  const BULK_POOL = "PoolV08ReportBulk111111111111111111111111111";
  const CLOSES = 240;
  const STEP_MS = 3 * 60 * 60 * 1000;

  function closedAtOf(index: number): number {
    return NOW - (index + 1) * STEP_MS;
  }

  /** Newest-first index: the OLDEST 40 closes carry the large PnL. */
  function pnlOf(index: number): number {
    return index >= CLOSES - 40 ? 100 : 1;
  }

  async function seedBulkLedger(): Promise<ReportAnalytics> {
    const layer = DbLive(":memory:");
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      for (let index = 0; index < CLOSES; index += 1) {
        const closedAt = closedAtOf(index);
        yield* db.savePosition(
          makePosition({
            poolAddress: BULK_POOL,
            positionId: `bulk-${index}`,
            positionPubKey: `bulk-${index}`,
            depositedUsd: 10,
            currentValueUsd: 10,
            entryPriceUsd: 150,
            timestamp: closedAt - 2 * 60 * 60 * 1000,
            entrySolPriceUsd: 100,
            realizedPnlUsd: pnlOf(index),
            closedAt,
          }),
        );
      }
      return yield* buildReportAnalytics({ db, nowMs: NOW });
    });
    return Effect.runPromise(Effect.provide(effect, layer));
  }

  it("keeps every close in capital-time and the daily charts past 200 rows", async () => {
    const report = await seedBulkLedger();
    // 40 oldest × $100 + 200 newest × $1. A 200-row newest-first window would
    // report $200 and 166.67 capital-days from only a subset of the ledger.
    expect(report.capitalTime.totalPnlUsd).toBeCloseTo(4_200);
    expect(report.capitalTime.capitalDays).toBeCloseTo(200, 6);
    // 40 oldest × $100 + 200 newest × $1. A 200-row newest-first window would
    // report $200 and 166.67 capital-days from only a subset of the ledger.
    expect(report.capitalTime.totalIntervals).toBe(CLOSES);
    expect(report.capitalTime.pricedIntervalsUsd).toBe(CLOSES);
    // realizedPnlSol is null on these rows: the USD total has a priced
    // denominator while the SOL total stays honestly unknown.
    expect(report.capitalTime.pricedIntervalsSol).toBe(0);
    expect(report.capitalTime.totalPnlSol).toBeNull();
    // 240 closes every 3h span 30 days: five Monday-first ISO weeks, starting
    // with the week of the OLDEST close. A truncated set starts a week later.
    const heatmapWeeks = report.charts.dailyHeatmap.split("\n");
    expect(heatmapWeeks).toHaveLength(5);
    expect(heatmapWeeks[0]).toContain("2026-11-16");
    expect(report.charts.pnlSparkline.length).toBeGreaterThan(0);
    // No snapshots were seeded, so markouts must stay unknown, not fabricated.
    expect(report.markouts.entryRows).toBe(0);
    expect(report.markouts.exitRows).toBe(0);
  }, 30_000);

  it("never measures a markout from a reference older than the snapshot lookback", async () => {
    const layer = DbLive(":memory:");
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          poolAddress: BULK_POOL,
          positionId: "stale-reference",
          positionPubKey: "stale-reference",
          depositedUsd: 100,
          currentValueUsd: 100,
          entryPriceUsd: 150,
          timestamp: NOW - 10 * 24 * 3_600_000,
          closedAt: NOW - 9 * 24 * 3_600_000,
          realizedPnlUsd: 3,
        }),
      );
      // The only snapshot is inside the lookback window, days after both the
      // entry and the close: measuring from it would report a +100% "15m"
      // markout for a reference no stored print describes.
      yield* db.saveSnapshot(snapshot(NOW - 2 * 24 * 3_600_000, 300, BULK_POOL));
      return yield* buildReportAnalytics({ db, nowMs: NOW });
    });
    const report = await Effect.runPromise(Effect.provide(effect, layer));
    expect(report.markouts.entryRows).toBe(0);
    expect(report.markouts.exitRows).toBe(0);
    expect(report.markouts.entryCohorts).toEqual([]);
    // The close itself still counts in the aggregate blocks.
    expect(report.capitalTime.totalPnlUsd).toBeCloseTo(3);
  });

  it("renders SOL PnL in SOL units with SOL precision", async () => {
    const report = await seedAndBuildReport();
    const text = formatReportText(report);
    // `totalPnlSol` is 0.02 SOL; a USD formatter would print `$0.02`.
    expect(text).toContain("+0.0200 SOL");
    expect(text).not.toContain("$0.02)");
    expect(text).toContain("$4.00");
  });

  it("reserves snapshot capacity for open positions ahead of closed pools", async () => {
    const layer = DbLive(":memory:");
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      // 45 closed pools whose references are OUTSIDE the lookback window: they
      // can contribute no markout and must not take a snapshot slot. Old code
      // listed closed pools first, so the 40-pool cap starved the open pool.
      for (let index = 0; index < 45; index += 1) {
        yield* db.savePosition(
          makePosition({
            poolAddress: `ClosedPool${index}1111111111111111111111111111`,
            positionId: `closed-${index}`,
            positionPubKey: `closed-${index}`,
            depositedUsd: 10,
            currentValueUsd: 10,
            entryPriceUsd: 150,
            timestamp: NOW - 20 * 24 * 3_600_000,
            closedAt: NOW - 19 * 24 * 3_600_000,
            realizedPnlUsd: 1,
          }),
        );
      }
      yield* db.savePosition(
        makePosition({
          poolAddress: BULK_POOL,
          positionId: "open-live",
          depositedUsd: 100,
          currentValueUsd: 101,
          entryPriceUsd: 150,
          timestamp: NOW - 3 * 3_600_000,
          lowerBinId: 4990,
          upperBinId: 5010,
        }),
      );
      yield* db.saveSnapshot(snapshot(NOW - 3 * 60_000, 152, BULK_POOL));
      return yield* buildReportAnalytics({ db, nowMs: NOW });
    });
    const report = await Effect.runPromise(Effect.provide(effect, layer));
    expect(report.charts.positionRangeBars.some((bar) => bar.poolAddress === BULK_POOL)).toBe(true);
  }, 30_000);

  it("keeps horizons UNKNOWN when the per-pool row cap discarded their prints", async () => {
    const layer = DbLive(":memory:");
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      const entryAt = NOW - 3 * 24 * 3_600_000;
      yield* db.savePosition(
        makePosition({
          poolAddress: BULK_POOL,
          positionId: "captrim",
          positionPubKey: "captrim",
          depositedUsd: 100,
          currentValueUsd: 100,
          entryPriceUsd: 150,
          timestamp: entryAt,
          closedAt: entryAt + 5 * 3_600_000,
          realizedPnlUsd: 2,
        }),
      );
      // 2,001 one-minute snapshots: the oldest (at the entry) is trimmed by the
      // 2,000-row cap, so the 15m/1h/4h prints no longer exist. Measuring the
      // first RETAINED print (~33h later) as a "15m" move would fabricate a
      // huge markout.
      for (let index = 0; index < 2_001; index += 1) {
        yield* db.saveSnapshot(
          snapshot(NOW - (2_001 - index) * 60_000, 150 + index / 1_000, BULK_POOL),
        );
      }
      return yield* buildReportAnalytics({ db, nowMs: NOW });
    });
    const report = await Effect.runPromise(Effect.provide(effect, layer));
    const cohort = report.markouts.entryCohorts.find((entry) => entry.cohort === "normal");
    expect(cohort).toBeDefined();
    for (const horizon of cohort!.horizons) expect(horizon.stats.count).toBe(0);
    expect(report.markouts.entryRows).toBe(1);
  }, 60_000);
});

interface ReportJson {
  readonly generatedAtMs?: number;
  readonly markouts?: { readonly entryCohorts?: ReadonlyArray<unknown> };
  readonly capitalTime?: { readonly capitalDays?: number | null };
  readonly charts?: { readonly pnlSparkline?: string };
  readonly meteoraHistory?: { readonly provenance?: string; readonly available?: boolean };
}

describe("prism report CLI (subprocess)", () => {
  it("emits one parseable JSON report with the gross-history provenance", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-report-e2e-"));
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
    // SAFETY: our own CLI's --json contract is one JSON document on stdout; a
    // parse failure is exactly the regression this test exists to catch.
    const parsed = JSON.parse(stdout.trim()) as ReportJson;
    expect(parsed.generatedAtMs).toBeTypeOf("number");
    expect(parsed.markouts?.entryCohorts).toEqual([]);
    expect(parsed.capitalTime?.capitalDays).toBeNull();
    expect(parsed.charts?.pnlSparkline).toBe("");
    expect(parsed.meteoraHistory?.provenance).toBe("meteora-datapi-gross");
    expect(parsed.meteoraHistory?.available).toBe(false);
  }, 60_000);
});
