import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { DbLive } from "../engine/db-service.js";
import { DbService, type DbApi } from "../engine/services.js";
import type { ExecutionOperationRecord } from "../engine/types.js";

let testDir: string | null = null;

afterEach(() => {
  if (testDir !== null) rmSync(testDir, { recursive: true, force: true });
  testDir = null;
});

function withDb<T>(run: (db: DbApi) => Effect.Effect<T, Error>): T {
  testDir = mkdtempSync(join(tmpdir(), "prism-monotonic-"));
  return Effect.runSync(
    Effect.gen(function* () {
      const db = yield* DbService;
      return yield* run(db);
    }).pipe(Effect.provide(DbLive(join(testDir, "prism.db")))),
  );
}

function operation(overrides: Partial<ExecutionOperationRecord>): ExecutionOperationRecord {
  return {
    id: "op-1",
    walletAddress: "wallet-1",
    agentInstanceId: "primary",
    candidateId: null,
    positionId: null,
    poolAddress: "pool-1",
    tokenMint: "mint-1",
    operationType: "entry",
    status: "prepared",
    amountAtomic: "100",
    txSignature: null,
    error: null,
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  };
}

describe("monotonic pool cooldown and execution operation writes", () => {
  it("keeps the higher consecutive OOR count and later cooldown", () => {
    const result = withDb((db) =>
      Effect.gen(function* () {
        yield* db.setPoolCooldown({
          poolAddress: "pool-1",
          cooldownUntil: 5_000,
          reason: "OOR exit",
          consecutiveOorExits: 3,
        });
        yield* db.setPoolCooldown({
          poolAddress: "pool-1",
          cooldownUntil: 2_000,
          reason: "Low yield exit",
          consecutiveOorExits: 1,
        });
        yield* db.setPoolCooldown({
          poolAddress: "pool-1",
          cooldownUntil: 9_000,
          reason: "OOR exit",
          consecutiveOorExits: 2,
        });
        return yield* db.getPoolCooldown("pool-1");
      }),
    );
    expect(result).toEqual({
      poolAddress: "pool-1",
      cooldownUntil: 9_000,
      reason: "OOR exit",
      consecutiveOorExits: 3,
    });
  });

  it("never regresses a confirmed execution operation or clears its signature", () => {
    const result = withDb((db) =>
      Effect.gen(function* () {
        yield* db.saveExecutionOperation(
          operation({ status: "confirmed", txSignature: "sig-1", updatedAt: 300 }),
        );
        yield* db.saveExecutionOperation(
          operation({ status: "prepared", txSignature: null, updatedAt: 200 }),
        );
        return yield* db.getExecutionOperation("op-1");
      }),
    );
    expect(result?.status).toBe("confirmed");
    expect(result?.txSignature).toBe("sig-1");
  });
});
