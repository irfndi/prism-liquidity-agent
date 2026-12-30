import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { DbLive } from "../engine/db-service.js";
import { DbService, type AlertApi, type DbApi, type EngineAlert } from "../engine/services.js";
import type { SettlementJobRecord } from "../engine/types.js";
import {
  processSettlementJobs,
  processSettlementJobsWithAlerts,
  settlementFailureAlerts,
} from "../engine/autonomous-runtime.js";
import { asOwner, makeAdapter, makePosition } from "./helpers.js";

const POSITION_ID = "pos-settlement-alert";
const POOL = "PoolSettlementAlert11111111111111111111111111";
const WALLET = "WalletSettlementAlert111111111111111111111111";
const MEME_MINT = "MemeSettlementAlertMint1111111111111111111111";

function settlementJob(overrides: Partial<SettlementJobRecord> = {}): SettlementJobRecord {
  return {
    id: "job-settlement-alert",
    walletAddress: WALLET,
    agentInstanceId: "primary",
    positionId: POSITION_ID,
    poolAddress: POOL,
    tokenMint: MEME_MINT,
    amountAtomic: "100000000",
    destinationAsset: "SOL",
    status: "confirmed",
    attempts: 1,
    nextRetryAt: null,
    txSignature: "sig-settlement-alert",
    confirmedOutputAtomic: "152000000",
    outputUsd: 19,
    executionCostUsd: 0,
    finalizedAt: null,
    realizedPnlUsd: null,
    expiresAt: 9_999_999,
    error: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe("settlement failure alerts", () => {
  it("alerts critically for newly terminal jobs and only informatively for skipped actualizations", () => {
    const newlyTerminal = settlementJob({
      id: "job-new-terminal",
      status: "terminal",
      error: "insufficient funds",
    });
    const alreadyTerminal = settlementJob({ id: "job-old-terminal", status: "terminal" });
    const alerts = settlementFailureAlerts(
      new Map([
        ["job-new-terminal", "pending"],
        ["job-old-terminal", "terminal"],
      ]),
      [newlyTerminal, alreadyTerminal],
      [
        {
          positionId: POSITION_ID,
          nonDirectWithdrawnUsd: 98,
          groupGrossSaleUsd: 19,
          bookedUsd: -5,
        },
      ],
    );
    expect(alerts).toHaveLength(2);
    const terminalAlert = alerts.find((alert) => alert.message.includes("terminalized"));
    expect(terminalAlert).toMatchObject({
      type: "settlement_failed",
      severity: "critical",
      poolAddress: POOL,
      positionId: POSITION_ID,
    });
    const skippedAlert = alerts.find((alert) => alert.message.includes("actualization skipped"));
    expect(skippedAlert).toMatchObject({
      type: "settlement_actualization_skipped",
      severity: "info",
      positionId: POSITION_ID,
      data: {
        coveragePct: 19.4,
        reason: "confirmed group sales cover less than 50% of the withdrawn non-direct leg",
      },
    });
    expect(skippedAlert?.message).toContain("19.4%");
  });

  it("invokes the actualization-skipped hook when group sales cover too little", async () => {
    const skipped: Array<{
      readonly positionId: string;
      readonly nonDirectWithdrawnUsd: number;
      readonly groupGrossSaleUsd: number;
      readonly bookedUsd: number;
    }> = [];
    await Effect.runPromise(
      asOwner<Effect.Effect<void, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db: DbApi = yield* DbService;
            yield* db.savePosition({
              ...makePosition({
                positionId: POSITION_ID,
                positionPubKey: "pos-settlement-alert-pubkey",
                poolAddress: POOL,
                depositedUsd: 100,
                currentValueUsd: 100,
                cumulativeFeesClaimedUsd: 0,
                cumulativeRewardsClaimedUsd: 0,
                entryOverheadUsd: 3,
                entrySolPriceUsd: 100,
                realizedPnlUsd: -5,
                realizedPnlSol: -0.05,
                settlementCloseSolProceedsUsd: null,
                settlementDirectLegProceedsUsd: 0,
                timestamp: 1_000,
                lastFeeClaimAt: 0,
              }),
            });
            yield* db.savePositionEvent({
              id: "exit-settlement-alert",
              poolAddress: POOL,
              positionPubKey: "pos-settlement-alert-pubkey",
              positionId: POSITION_ID,
              event: "EXIT",
              valueUsd: 95,
              feesUsd: 0,
              price: 100,
              metadata: { modeledCostsUsd: 0, realizedPnlUsd: -5 },
              createdAt: 1_500,
            });
            const job = settlementJob();
            yield* db.saveSettlementJob(job);
            yield* processSettlementJobs({
              adapter: makeAdapter({}),
              db,
              jobs: [job],
              mode: "live",
              now: 10_000,
              maxSwapSlippageBps: 50,
              liveCloseTxCostUsd: 0,
              liveClaimTxCostUsd: 0,
              solPriceUsd: 100,
              onActualizationSkipped: (details) => {
                skipped.push(details);
              },
            });
          }),
          DbLive(":memory:"),
        ),
      ),
    );
    expect(skipped).toEqual([
      {
        positionId: POSITION_ID,
        nonDirectWithdrawnUsd: 98,
        groupGrossSaleUsd: 19,
        bookedUsd: -5,
      },
    ]);
  });

  it("emits an info notice, not a critical failure, when a confirmed sale skips actualization", async () => {
    const alerts: EngineAlert[] = [];
    const alertSvc: AlertApi = {
      sendAlert: (alert) => Effect.sync(() => alerts.push(alert)),
      recordFeeClaim: () => Effect.void,
    };
    await Effect.runPromise(
      asOwner<Effect.Effect<void, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db: DbApi = yield* DbService;
            yield* db.savePosition({
              ...makePosition({
                positionId: POSITION_ID,
                positionPubKey: "pos-settlement-alert-pubkey",
                poolAddress: POOL,
                depositedUsd: 100,
                currentValueUsd: 100,
                cumulativeFeesClaimedUsd: 0,
                cumulativeRewardsClaimedUsd: 0,
                entryOverheadUsd: 3,
                entrySolPriceUsd: 100,
                realizedPnlUsd: -5,
                realizedPnlSol: -0.05,
                settlementCloseSolProceedsUsd: null,
                settlementDirectLegProceedsUsd: 0,
                timestamp: 1_000,
                lastFeeClaimAt: 0,
              }),
            });
            yield* db.savePositionEvent({
              id: "exit-settlement-alert",
              poolAddress: POOL,
              positionPubKey: "pos-settlement-alert-pubkey",
              positionId: POSITION_ID,
              event: "EXIT",
              valueUsd: 95,
              feesUsd: 0,
              price: 100,
              metadata: { modeledCostsUsd: 0, realizedPnlUsd: -5 },
              createdAt: 1_500,
            });
            const job = settlementJob();
            yield* db.saveSettlementJob(job);
            yield* processSettlementJobsWithAlerts({
              adapter: makeAdapter({}),
              db,
              jobs: [job],
              mode: "live",
              now: 10_000,
              maxSwapSlippageBps: 50,
              liveCloseTxCostUsd: 0,
              liveClaimTxCostUsd: 0,
              solPriceUsd: 100,
              alertSvc,
            });
          }),
          DbLive(":memory:"),
        ),
      ),
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      type: "settlement_actualization_skipped",
      severity: "info",
      positionId: POSITION_ID,
      data: {
        coveragePct: 19.4,
        reason: "confirmed group sales cover less than 50% of the withdrawn non-direct leg",
      },
    });
    expect(alerts.some((alert) => alert.severity === "critical")).toBe(false);
    expect(alerts.some((alert) => alert.type === "settlement_failed")).toBe(false);
  });
});
