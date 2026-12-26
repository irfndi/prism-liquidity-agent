import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { buildReportAnalytics } from "../engine/report-analytics.js";
import { formatReportFeeEfficiencyLines } from "../engine/report-book-economics.js";
import { validateCliEnvelope } from "../engine/harness-contracts.js";
import { CYCLE_HEALTH_METADATA_KEY, serializeCycleHealth } from "../engine/cycle-health.js";
import { makePosition } from "./helpers.js";

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const POOL_A = "PoolFeeEffA11111111111111111111111111111111111";
const POOL_B = "PoolFeeEffB11111111111111111111111111111111111";
const POOL_C = "PoolFeeEffC11111111111111111111111111111111111";

async function buildReport() {
  const layer = DbLive(":memory:");
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePosition({
            poolAddress: POOL_A,
            positionId: "paper-normal-50",
            positionPubKey: "paper-normal-50",
            depositedUsd: 50,
            currentValueUsd: 50,
            realizedPnlUsd: -2,
            cumulativeFeesClaimedUsd: 1,
            cumulativeRewardsClaimedUsd: 0,
            timestamp: NOW - 4 * 3_600_000,
            closedAt: NOW - 2 * 3_600_000,
            entryOverheadUsd: 0.127,
          }),
        );
        yield* db.savePositionEvent({
          id: "ev-paper-enter",
          poolAddress: POOL_A,
          positionPubKey: "paper-normal-50",
          positionId: "paper-normal-50",
          event: "ENTER",
          valueUsd: 50,
          feesUsd: null,
          price: 1,
          metadata: {
            entryOverheadUsd: 0.127,
            entrySwapCostUsd: 0.125,
            entryTxGasUsd: 0.001,
            entryPriorityFeeUsd: 0.001,
            rentLockUsd: 6.75,
          },
          createdAt: NOW - 4 * 3_600_000,
        });
        yield* db.savePositionEvent({
          id: "ev-paper-exit",
          poolAddress: POOL_A,
          positionPubKey: "paper-normal-50",
          positionId: "paper-normal-50",
          event: "EXIT",
          valueUsd: 48,
          feesUsd: 1,
          price: 1,
          metadata: { rentLockRefundUsd: 6.75, modeledCostsUsd: 0.3 },
          createdAt: NOW - 2 * 3_600_000,
        });
        yield* db.savePosition(
          makePosition({
            poolAddress: POOL_B,
            positionId: "live-runner-100",
            positionPubKey: "live-runner-100",
            depositedUsd: 100,
            currentValueUsd: 100,
            realizedPnlUsd: 8,
            cumulativeFeesClaimedUsd: 3,
            cumulativeRewardsClaimedUsd: 0,
            timestamp: NOW - 6 * 3_600_000,
            closedAt: NOW - 3 * 3_600_000,
            entryOverheadUsd: 1.42,
            positionMode: "launch",
          }),
        );
        yield* db.savePositionEvent({
          id: "ev-live-enter",
          poolAddress: POOL_B,
          positionPubKey: "live-runner-100",
          positionId: "live-runner-100",
          event: "ENTER",
          valueUsd: 100,
          feesUsd: null,
          price: 1,
          metadata: {
            entryOverheadUsd: 1.42,
            adapterOverheadUsd: 1.25,
            prepCostUsd: 0.17,
          },
          createdAt: NOW - 6 * 3_600_000,
        });
        yield* db.savePositionEvent({
          id: "ev-live-exit",
          poolAddress: POOL_B,
          positionPubKey: "live-runner-100",
          positionId: "live-runner-100",
          event: "EXIT",
          valueUsd: 108,
          feesUsd: 3,
          price: 1,
          metadata: {
            entryOverheadUsd: 1.42,
            grossWithdrawnUsd: 109.42,
            modeledCostsUsd: 0.4,
          },
          createdAt: NOW - 3 * 3_600_000,
        });
        yield* db.savePosition(
          makePosition({
            poolAddress: POOL_C,
            positionId: "legacy-normal-20",
            positionPubKey: "legacy-normal-20",
            depositedUsd: 20,
            currentValueUsd: 20,
            realizedPnlUsd: 1,
            cumulativeFeesClaimedUsd: 0.5,
            cumulativeRewardsClaimedUsd: 0,
            timestamp: NOW - 3 * 3_600_000,
            closedAt: NOW - 1 * 3_600_000,
            entryOverheadUsd: 1.25,
          }),
        );
        yield* db.setMetadata(
          CYCLE_HEALTH_METADATA_KEY,
          serializeCycleHealth({
            timestamp: NOW,
            budgetSkipped: 0,
            rpc429s: 0,
            walletBalanceUsd: 100,
            solPriceUsd: 60,
          }),
        );
        return yield* buildReportAnalytics({ db, nowMs: NOW });
      }),
      layer,
    ),
  );
}

describe("report fee efficiency and overhead decomposition", () => {
  // oxlint-disable-next-line complexity -- multi-metric report assertions.
  it("adds capital deployed %, gross fee yield, and net-after-cost PnL per lane and ticket bucket", async () => {
    const report = await buildReport();
    const fee = report.feeEfficiency;
    expect(fee.equityUsd).toBeCloseTo(100, 9);
    expect(fee.averageDeployedUsd).toBeCloseTo(report.capitalTime.averageDeployedUsd ?? 0, 9);
    expect(fee.capitalDeployedPct).toBeCloseTo(((fee.averageDeployedUsd ?? 0) / 100) * 100, 9);
    expect(fee.grossFeeYieldOnDeployedPct).toBeCloseTo((4.5 / 170) * 100, 9);
    expect(fee.netAfterCostPnlUsd).toBeCloseTo(7, 9);
    expect(fee.netAfterCostPnlPct).toBeCloseTo((7 / 170) * 100, 9);

    const launchLane = fee.byLane.find((lane) => lane.key === "launch");
    expect(launchLane).toMatchObject({
      closedTrades: 1,
      pricedTrades: 1,
      deployedCapitalUsd: 100,
      claimedFeesUsd: 3,
      netAfterCostPnlUsd: 8,
    });
    expect(launchLane?.grossFeeYieldOnDeployedPct).toBeCloseTo(3, 9);
    expect(launchLane?.netAfterCostPnlPct).toBeCloseTo(8, 9);
    const normalLane = fee.byLane.find((lane) => lane.key === "normal");
    expect(normalLane).toMatchObject({
      closedTrades: 2,
      pricedTrades: 2,
      deployedCapitalUsd: 70,
      claimedFeesUsd: 1.5,
      netAfterCostPnlUsd: -1,
    });
    expect(normalLane?.grossFeeYieldOnDeployedPct).toBeCloseTo((1.5 / 70) * 100, 9);
    expect(normalLane?.netAfterCostPnlPct).toBeCloseTo((-1 / 70) * 100, 9);

    const bucket = fee.byTicketBucket.find((row) => row.key === "large");
    expect(bucket).toMatchObject({
      label: "$40-60",
      closedTrades: 1,
      deployedCapitalUsd: 50,
      claimedFeesUsd: 1,
      netAfterCostPnlUsd: -2,
    });
    expect(bucket?.grossFeeYieldOnDeployedPct).toBeCloseTo(2, 9);

    // Same additive fields on the existing performance lane rows and cohorts.
    const launchPerf = report.performance.byLane.find((lane) => lane.lane === "launch");
    expect(launchPerf?.netAfterCostPnlUsd).toBeCloseTo(8, 9);
    expect(launchPerf?.netAfterCostPnlPct).toBeCloseTo(8, 9);
    expect(launchPerf?.grossFeeYieldOnDeployedPct).toBeCloseTo(3, 9);
    const largeCohort = report.ticketSizeCohorts.buckets.find((row) => row.key === "large");
    expect(largeCohort?.netAfterCostPnlUsd).toBeCloseTo(-2, 9);
    expect(largeCohort?.netAfterCostPnlPct).toBeCloseTo(-4, 9);
    expect(largeCohort?.grossFeeYieldOnDeployedPct).toBeCloseTo(2, 9);
  });

  // oxlint-disable-next-line complexity -- multi-bucket decomposition assertions.
  it("reports rent vs sunk decomposition per ticket bucket with honest partial/legacy handling", async () => {
    const report = await buildReport();
    const large = report.ticketSizeCohorts.buckets.find((row) => row.key === "large");
    expect(large?.avgRefundableRentUsd).toBeCloseTo(6.75, 9);
    expect(large?.avgSunkEntryCostUsd).toBeCloseTo(0.127, 9);
    expect(large?.avgUnallocatedEntryOverheadUsd).toBe(0);
    expect(large?.overheadDecompositionCompleteTrades).toBe(1);

    const whale = report.ticketSizeCohorts.buckets.find((row) => row.key === "whale");
    expect(whale?.avgRefundableRentUsd).toBeNull();
    expect(whale?.avgSunkEntryCostUsd).toBeCloseTo(0.17, 9);
    expect(whale?.avgUnallocatedEntryOverheadUsd).toBeCloseTo(1.25, 9);
    expect(whale?.overheadDecompositionCompleteTrades).toBe(0);

    const small = report.ticketSizeCohorts.buckets.find((row) => row.key === "small");
    expect(small?.avgRefundableRentUsd).toBeNull();
    expect(small?.avgSunkEntryCostUsd).toBeNull();
    expect(small?.avgUnallocatedEntryOverheadUsd).toBeCloseTo(1.25, 9);
    expect(small?.overheadDecompositionCompleteTrades).toBe(0);
  });

  it("keeps the report envelope additive and formats concise human lines", async () => {
    const report = await buildReport();
    // SAFETY: JSON round-trip yields the plain report graph the CLI validates.
    const json = JSON.parse(JSON.stringify(report)) as never;
    expect(validateCliEnvelope("report", json)).toEqual({ ok: true, issues: [] });

    const lines = formatReportFeeEfficiencyLines(report.feeEfficiency);
    expect(lines[0]).toContain("Fee efficiency:");
    expect(lines[0]).toContain("gross fee yield");
    expect(lines[0]).toContain("net after cost");
    expect(lines.some((line) => line.includes("Lanes:"))).toBe(true);
    expect(lines.some((line) => line.includes("Tickets:"))).toBe(true);
  });
});
