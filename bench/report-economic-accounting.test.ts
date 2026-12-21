import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { DbLive } from "../engine/db-service.js";
import { DbService, type DbApi } from "../engine/services.js";
import type { ExecutionOperationRecord, SettlementJobRecord } from "../engine/types.js";
import { buildReportAnalytics } from "../engine/report-analytics.js";
import { validateCliEnvelope } from "../engine/harness-contracts.js";
import { formatReportText } from "../cli/report.js";
import { makePosition } from "./helpers.js";

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const WALLET = "WalletReportEconomic1111111111111111111111111";
const POOL = "PoolReportEconomic11111111111111111111111111";
const MINT = "MintReportEconomic11111111111111111111111111";

function settlementJob(overrides: Partial<SettlementJobRecord> = {}): SettlementJobRecord {
  return {
    id: "job-1",
    walletAddress: WALLET,
    agentInstanceId: "primary",
    positionId: "rollback:entry-1",
    poolAddress: POOL,
    tokenMint: MINT,
    amountAtomic: "1000000",
    destinationAsset: "SOL",
    status: "confirmed",
    attempts: 1,
    nextRetryAt: null,
    txSignature: "sig",
    confirmedOutputAtomic: "100000",
    outputUsd: 20,
    executionCostUsd: 0.3,
    finalizedAt: null,
    realizedPnlUsd: null,
    expiresAt: NOW + 60_000,
    error: null,
    createdAt: NOW - 3_600_000,
    updatedAt: NOW - 3_500_000,
    ...overrides,
  };
}

function rollbackOperation(status: ExecutionOperationRecord["status"]): ExecutionOperationRecord {
  return {
    id: `op-${status}`,
    walletAddress: WALLET,
    agentInstanceId: "primary",
    candidateId: null,
    positionId: null,
    poolAddress: POOL,
    tokenMint: MINT,
    operationType: "rollback",
    status,
    amountAtomic: null,
    txSignature: null,
    error: null,
    createdAt: NOW - 3_600_000,
    updatedAt: NOW - 3_500_000,
  };
}

function seed(db: DbApi): Effect.Effect<void, Error, never> {
  return Effect.gen(function* () {
    yield* db.savePosition(
      makePosition({
        positionId: "trusted-close",
        positionPubKey: "trusted-close",
        poolAddress: POOL,
        depositedUsd: 100,
        currentValueUsd: 100,
        entryPriceUsd: 1,
        entrySolPriceUsd: 100,
        entryOverheadUsd: 2.96,
        timestamp: NOW - 2 * 3_600_000,
        closedAt: NOW - 3_600_000,
        realizedPnlUsd: 10,
        realizedPnlSol: 0.1,
      }),
    );
    yield* db.saveSettlementJob(settlementJob());
    yield* db.saveSettlementJob(
      settlementJob({
        id: "job-orphan",
        positionId: "orphan:abc",
        outputUsd: 5,
        executionCostUsd: 0.1,
      }),
    );
    yield* db.saveSettlementJob(
      settlementJob({
        id: "job-pending",
        positionId: "rollback:entry-2",
        status: "pending",
        txSignature: null,
        confirmedOutputAtomic: null,
        outputUsd: null,
        executionCostUsd: null,
      }),
    );
    yield* db.saveExecutionOperation(rollbackOperation("failed"));
    yield* db.saveExecutionOperation(rollbackOperation("retryable"));
    yield* db.saveExecutionOperation({
      ...rollbackOperation("failed"),
      id: "entry-failed",
      operationType: "entry",
    });
  });
}

function build(walletAddress: string | null) {
  const layer = DbLive(":memory:");
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* seed(db);
        return yield* buildReportAnalytics({
          db,
          nowMs: NOW,
          walletAddress,
          agentInstanceId: "primary",
        });
      }),
      layer,
    ),
  );
}

describe("report economic accounting (synthetic settlement spread)", () => {
  it("adds adjusted net and synthetic spread provenance without changing closed-trade metrics", async () => {
    const report = await build(WALLET);
    // Closed-trade and LP-score cohorts are untouched.
    expect(report.performance.closedTrades).toBe(1);
    expect(report.performance.pricedTrades).toBe(1);
    expect(report.performance.netRealizedPnlUsd).toBeCloseTo(10, 10);
    expect(report.lpScore.usd.metrics.netPnl).toBeCloseTo(10, 10);

    const accounting = report.economicAccounting;
    expect(accounting.closedTradeNetRealizedUsd).toBeCloseTo(10, 10);
    expect(accounting.unbookedSyntheticSettlementSpreadUsd).toBeCloseTo(0.4, 10);
    expect(accounting.economicNetIncludingSettlementSpreadUsd).toBeCloseTo(9.6, 10);
    expect(accounting.syntheticSettlements.totalJobs).toBe(3);
    expect(accounting.syntheticSettlements.confirmedJobs).toBe(2);
    expect(accounting.syntheticSettlements.recoveredProceedsUsd).toBeCloseTo(25, 10);
    expect(accounting.syntheticSettlements.swapSpreadUsd).toBeCloseTo(0.4, 10);
    expect(accounting.syntheticSettlements.rollback).toMatchObject({
      totalJobs: 2,
      confirmedJobs: 1,
      recoveredProceedsUsd: 20,
    });
    expect(accounting.syntheticSettlements.rollback.swapSpreadUsd).toBeCloseTo(0.3, 10);
    expect(accounting.syntheticSettlements.orphan).toMatchObject({
      totalJobs: 1,
      confirmedJobs: 1,
      recoveredProceedsUsd: 5,
    });
    expect(accounting.syntheticSettlements.rollbackOperations).toEqual({
      total: 2,
      failed: 1,
      retryable: 1,
    });
    expect(accounting.syntheticSettlements.provenance).toContain(
      "settlement_jobs.execution_cost_usd",
    );
    expect(accounting.note).toContain(
      "closed-trade performance and Fabriq/LP-score cohorts are unchanged",
    );

    // SAFETY: JSON round-trip is plain serializable report data.
    const json = JSON.parse(JSON.stringify(report)) as never;
    expect(validateCliEnvelope("report", json)).toEqual({ ok: true, issues: [] });
    const text = formatReportText(report);
    expect(text).toContain("Economic accounting");
    expect(text).toContain("unbooked synthetic settlement spread: -$0.40");
    expect(text).toContain("economic net incl. settlement spread: +$9.60");
  });

  it("keeps synthetic spread zero when no wallet is scoped", async () => {
    const report = await build(null);
    expect(report.economicAccounting.unbookedSyntheticSettlementSpreadUsd).toBe(0);
    expect(report.economicAccounting.economicNetIncludingSettlementSpreadUsd).toBeCloseTo(10, 10);
    expect(report.economicAccounting.syntheticSettlements.totalJobs).toBe(0);
    expect(report.performance.netRealizedPnlUsd).toBeCloseTo(10, 10);
  });
});
