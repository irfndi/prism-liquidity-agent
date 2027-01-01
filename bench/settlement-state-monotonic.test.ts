import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import type { SettlementJobRecord } from "../engine/types.js";
import { asOwner, makePosition } from "./helpers.js";

const WALLET = "WalletState1111111111111111111111111111111111";
const AGENT = "primary";
const MINT = "MemeStateMint11111111111111111111111111111111";
const POSITION_ID = "pos-state-1";

function job(overrides: Partial<SettlementJobRecord> = {}): SettlementJobRecord {
  return {
    id: "job-state-1",
    walletAddress: WALLET,
    agentInstanceId: AGENT,
    positionId: POSITION_ID,
    poolAddress: "PoolState1111111111111111111111111111111111",
    tokenMint: MINT,
    amountAtomic: "1000000",
    destinationAsset: "SOL",
    status: "pending",
    attempts: 0,
    nextRetryAt: null,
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

async function run<T>(
  fn: (
    db: import("../engine/services.js").DbApi,
  ) => Effect.Effect<T, Error, import("../engine/services.js").DbService>,
): Promise<T> {
  return Effect.runPromise(
    asOwner<Effect.Effect<T, Error, never>>(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePosition({
            positionId: POSITION_ID,
            poolAddress: "PoolState1111111111111111111111111111111111",
            positionPubKey: POSITION_ID,
          }),
        );
        return yield* fn(db);
      }).pipe(Effect.provide(DbLive(":memory:"))),
    ),
  );
}

describe("settlement job state monotonicity", () => {
  it("a stale prepared save cannot regress submitted state or clear the broadcast signature", async () => {
    const result = await run((db) =>
      Effect.gen(function* () {
        yield* db.saveSettlementJob(job());
        yield* db.saveSettlementJob(
          job({ status: "submitted", txSignature: "sig-one", attempts: 1 }),
        );
        yield* db.saveSettlementJob(job({ status: "prepared", txSignature: null, attempts: 1 }));
        return yield* db.getSettlementJob("job-state-1");
      }),
    );
    expect(result?.status).toBe("submitted");
    expect(result?.txSignature).toBe("sig-one");
  });

  it("a terminal job cannot be revived by a stale retryable save", async () => {
    const result = await run((db) =>
      Effect.gen(function* () {
        yield* db.saveSettlementJob(job());
        yield* db.saveSettlementJob(job({ status: "terminal", error: "expired" }));
        yield* db.saveSettlementJob(job({ status: "retryable", error: null }));
        return yield* db.getSettlementJob("job-state-1");
      }),
    );
    expect(result?.status).toBe("terminal");
  });

  it("saveSettlementJob never clears finalize markers", async () => {
    const result = await run((db) =>
      Effect.gen(function* () {
        yield* db.saveSettlementJob(
          job({
            status: "confirmed",
            confirmedOutputAtomic: "500",
            outputUsd: 5,
            executionCostUsd: 0,
            finalizedAt: 500,
            realizedPnlUsd: 3,
          }),
        );
        yield* db.saveSettlementJob(
          job({
            status: "confirmed",
            confirmedOutputAtomic: "500",
            outputUsd: 5,
            executionCostUsd: 0,
            finalizedAt: null,
            realizedPnlUsd: null,
          }),
        );
        return yield* db.getSettlementJob("job-state-1");
      }),
    );
    expect(result?.finalizedAt).toBe(500);
    expect(result?.realizedPnlUsd).toBe(3);
  });

  it("finalizeSettlementGroup latches: a second finalize cannot write duplicate adjustment events", async () => {
    const result = await run((db) =>
      Effect.gen(function* () {
        yield* db.savePosition(
          makePosition({
            positionId: POSITION_ID,
            positionPubKey: "pos-state-pubkey",
            poolAddress: "PoolState1111111111111111111111111111111111",
            realizedPnlUsd: 0,
          }),
        );
        yield* db.saveSettlementJob(
          job({
            status: "confirmed",
            txSignature: "sig-state",
            confirmedOutputAtomic: "500",
            outputUsd: 5,
            executionCostUsd: 0,
          }),
        );
        const actualization = {
          fromUsd: 0,
          toUsd: 5,
          fromSol: null,
          toSol: null,
          residualModeledCostsUsd: 0,
          negativeResidual: false,
        };
        yield* db.finalizeSettlementGroup({
          positionId: POSITION_ID,
          realizedPnlUsd: 5,
          jobIds: ["job-state-1"],
          finalizedAt: 100,
          signalSnapshotId: null,
          settlementActualization: actualization,
        });
        const second = yield* db
          .finalizeSettlementGroup({
            positionId: POSITION_ID,
            realizedPnlUsd: 9,
            jobIds: ["job-state-1"],
            finalizedAt: 200,
            signalSnapshotId: null,
            settlementActualization: { ...actualization, fromUsd: 5, toUsd: 9 },
          })
          .pipe(
            Effect.as("ok" as const),
            Effect.catch(() => Effect.succeed("failed" as const)),
          );
        const events = yield* db.getPositionEventsByPosition(POSITION_ID);
        const adjustments = events.filter(
          (event) => event.metadata !== null && event.metadata.includes("settlement_actualized"),
        );
        const position = yield* db.getPosition(POSITION_ID);
        const stored = yield* db.getSettlementJob("job-state-1");
        return { second, adjustments, position, stored };
      }),
    );
    expect(result.second).toBe("failed");
    expect(result.adjustments).toHaveLength(1);
    expect(result.position?.realizedPnlUsd).toBe(5);
    expect(result.stored?.finalizedAt).toBe(100);
  });
});
