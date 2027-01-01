/**
 * Real-persistence guard for settlement jobs: a stale terminal write must
 * never overwrite a confirmed row (concurrent workers / late retries).
 * Exercises the actual DbLive SQLite upsert, not a fabricated adapter.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import type { SettlementJobRecord } from "../engine/types.js";
import { asOwner } from "./helpers.js";

function job(overrides: Partial<SettlementJobRecord> = {}): SettlementJobRecord {
  return {
    id: "job-1",
    walletAddress: "wallet-1",
    agentInstanceId: "primary",
    positionId: null,
    attributionKey: "orphan:pos-1",
    poolAddress: "pool-1",
    tokenMint: "mint-1",
    amountAtomic: "1000000",
    destinationAsset: "SOL",
    status: "prepared",
    attempts: 1,
    nextRetryAt: null,
    txSignature: "sig-1",
    confirmedOutputAtomic: "500000000",
    outputUsd: 50,
    executionCostUsd: 0.25,
    finalizedAt: null,
    realizedPnlUsd: null,
    expiresAt: 9_999_999,
    error: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe("saveSettlementJob confirmed-preservation guard", () => {
  it("a stale terminal write does not erase a confirmed settlement", async () => {
    const layer = DbLive(":memory:");
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveSettlementJob(job({ status: "confirmed" }));
        yield* db.saveSettlementJob(
          job({
            status: "terminal",
            error: "expired",
            confirmedOutputAtomic: null,
            outputUsd: null,
          }),
        );
        const jobs = yield* db.listSettlementJobs("wallet-1", "primary");
        expect(jobs).toHaveLength(1);
        expect(jobs[0]?.status).toBe("confirmed");
        expect(jobs[0]?.confirmedOutputAtomic).toBe("500000000");
        expect(jobs[0]?.outputUsd).toBe(50);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("a terminal write lands over a confirmed row whose output fields are NULL (migration-21 shape)", async () => {
    const layer = DbLive(":memory:");
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        // Pre-migration-21 row shape: status confirmed, outputs never backfilled.
        yield* db.saveSettlementJob(
          job({
            status: "confirmed",
            confirmedOutputAtomic: null,
            outputUsd: null,
            executionCostUsd: null,
          }),
        );
        yield* db.saveSettlementJob(job({ status: "terminal", error: "expired without evidence" }));
        const jobs = yield* db.listSettlementJobs("wallet-1", "primary");
        expect(jobs[0]?.status).toBe("terminal");
      }).pipe(Effect.provide(layer)),
    );
  });

  it("a failing SQLite write surfaces as a typed failure, not a defect", async () => {
    // Regression (CodeRabbit #412): saveSettlementJob used Effect.sync, so a
    // database throw became a defect that bypassed callers' typed catches
    // (incl. the [settlement-persist-failed] warn). An unbindable parameter
    // makes bun:sqlite throw synchronously inside the write.
    const layer = DbLive(":memory:");
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        // SAFETY: deliberately unbindable value to force the write to throw.
        return yield* db
          .saveSettlementJob(job({ amountAtomic: asOwner<string>({}) }))
          .pipe(Effect.result);
      }).pipe(Effect.provide(layer)),
    );
    // Typed failure (Effect.result captures Fail only; a defect would have
    // torn down the gen above instead of returning a Failure result).
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(result.failure).toBeInstanceOf(Error);
    }
  });

  it("a later confirmed write still lands after a terminal save", async () => {
    const layer = DbLive(":memory:");
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveSettlementJob(job({ status: "terminal", error: "expired" }));
        yield* db.saveSettlementJob(job({ status: "confirmed" }));
        const jobs = yield* db.listSettlementJobs("wallet-1", "primary");
        expect(jobs[0]?.status).toBe("confirmed");
      }).pipe(Effect.provide(layer)),
    );
  });
});
