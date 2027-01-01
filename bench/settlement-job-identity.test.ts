import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import type { SettlementJobRecord } from "../engine/types.js";
import { settlementJobsForReceipts } from "../engine/cycle/execution-context.js";
import { asOwner, makePosition } from "./helpers.js";

function job(overrides: Partial<SettlementJobRecord> = {}): SettlementJobRecord {
  return {
    id: "exit:pos-1:mint-1:1000",
    walletAddress: "WalletId1111111111111111111111111111111111111",
    agentInstanceId: "primary",
    positionId: "pos-1",
    poolAddress: "PoolId11111111111111111111111111111111111111",
    tokenMint: "mint-1",
    amountAtomic: "1000",
    destinationAsset: "SOL",
    status: "pending",
    attempts: 0,
    nextRetryAt: 1,
    txSignature: null,
    confirmedOutputAtomic: null,
    outputUsd: null,
    executionCostUsd: null,
    finalizedAt: null,
    realizedPnlUsd: null,
    expiresAt: 9_999_999,
    error: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe("settlement job deterministic identity", () => {
  it("createSettlementJob never overwrites an existing row with the same id", async () => {
    const result = await Effect.runPromise(
      asOwner<
        Effect.Effect<{ created: boolean; stored: SettlementJobRecord | null }, Error, never>
      >(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.savePosition(
            makePosition({
              positionId: "pos-1",
              poolAddress: "PoolId11111111111111111111111111111111111111",
              positionPubKey: "pos-1",
            }),
          );
          const original = job();
          yield* db.saveSettlementJob(original);
          const created = yield* db.createSettlementJob!(job({ status: "retryable", attempts: 3 }));
          const stored = yield* db.getSettlementJob(original.id);
          return { created, stored };
        }).pipe(Effect.provide(DbLive(":memory:"))),
      ),
    );
    expect(result.created).toBe(false);
    expect(result.stored?.status).toBe("pending");
    expect(result.stored?.attempts).toBe(0);
  });

  it("rollback jobs for the same position and receipt share one deterministic id", () => {
    const base = {
      context: {
        walletAddress: "WalletId",
        agentInstanceId: "primary",
        settlementMaxPendingMs: 60_000,
      },
      positionId: "pos-rb",
      poolAddress: "pool-rb",
      receipts: [
        // SAFETY: the identity test only reads outputMint and acquiredAmountAtomic.
        {
          outputMint: "mint-1",
          acquiredAmountAtomic: 100n,
        } as never,
      ],
      now: 1000,
    };
    // SAFETY: the fixture provides the context and receipt fields this mapper reads.
    const first = settlementJobsForReceipts(base as never);
    // SAFETY: same fixture as the first call.
    const second = settlementJobsForReceipts(base as never);
    expect(first[0]?.id).toBe(second[0]?.id);
  });
});
