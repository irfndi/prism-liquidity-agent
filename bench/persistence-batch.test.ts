import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { DbLive } from "../engine/db-service.js";
import { DbService, AuditService } from "../engine/services.js";
import { AuditLive } from "../engine/audit-service.js";
import type { PoolSnapshot } from "../engine/types.js";
import { makePosition } from "./helpers.js";

function run<T, R>(effect: Effect.Effect<T, Error, R>, layer: Layer.Layer<R, never, never>): T {
  // SAFETY: Effect.provide eliminates the layer's R parameter for this fixture harness.
  return Effect.runSync(Effect.provide(effect, layer) as Effect.Effect<T, Error, never>);
}

function snapshot(timestamp: number): PoolSnapshot {
  return {
    poolAddress: "BatchPool11111111111111111111111111111111111",
    timestamp,
    activeBinId: 5000,
    tvlUsd: 100_000,
    volume24hUsd: 30_000,
    fees24hUsd: 300,
    apr: 60,
    currentPrice: 150,
    binStep: 10,
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    binArray: {
      lowerBinId: 4980,
      upperBinId: 5020,
      bins: [],
      activeBinId: 5000,
      binStep: 10,
      reservesKnown: true,
    },
    statsSource: "datapi",
  };
}

function auditRecord(id: string, timestamp: number) {
  return {
    id,
    timestamp,
    cycleId: "cycle-batch",
    poolAddress: "BatchPool11111111111111111111111111111111111",
    action: "HOLD",
    confidence: 0.5,
    reasoning: "batch test",
    metricsJson: null,
    riskResultJson: null,
    executed: false,
    paperTrading: true,
    txSignature: null,
    error: null,
    ruleIdsJson: null,
    policyVersion: null,
    positionId: null,
  };
}

const layer = Layer.provideMerge(AuditLive, DbLive(":memory:"));

describe("diagnostic persistence batch seam", () => {
  it("buffers audit + snapshot writes until flush, while position writes stay immediate", () => {
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const audit = yield* AuditService;
        const begin = db.beginPersistenceBatch;
        const flush = db.flushPersistenceBatch;
        expect(begin).toBeDefined();
        expect(flush).toBeDefined();
        if (begin === undefined || flush === undefined) return;

        yield* begin();
        yield* audit.recordDecision({
          timestamp: 100,
          cycleId: "cycle-batch",
          poolAddress: "BatchPool11111111111111111111111111111111111",
          action: "HOLD",
          confidence: 0.5,
          reasoning: "buffered",
          riskResult: { approved: true, reason: "ok" },
          executed: false,
          paperTrading: true,
        });
        yield* db.saveSnapshot(snapshot(100));
        const position = makePosition();
        yield* db.savePosition(position);

        // Diagnostic rows are not visible outside the batch until flush.
        expect(yield* db.getRecentAudit(10)).toHaveLength(0);
        // Execution-critical position writes are never buffered by the seam.
        expect(yield* db.getPosition(position.positionId)).not.toBeNull();
        expect(
          yield* db.getSnapshots("BatchPool11111111111111111111111111111111111", 0, 200),
        ).toHaveLength(0);

        yield* flush();
        expect(yield* db.getRecentAudit(10)).toHaveLength(1);
        expect(
          yield* db.getSnapshots("BatchPool11111111111111111111111111111111111", 0, 200),
        ).toHaveLength(1);

        // After flush, writes are immediate again.
        yield* audit.recordDecision({
          timestamp: 200,
          cycleId: "cycle-batch",
          poolAddress: "BatchPool11111111111111111111111111111111111",
          action: "ENTER",
          confidence: 0.8,
          reasoning: "immediate",
          riskResult: { approved: true, reason: "ok" },
          executed: false,
          paperTrading: true,
        });
        expect(yield* db.getRecentAudit(10)).toHaveLength(2);
      }),
      layer,
    );
  });

  it("rolls back the whole transaction on a duplicate audit failure and clears the batch", () => {
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const begin = db.beginPersistenceBatch;
        const flush = db.flushPersistenceBatch;
        if (begin === undefined || flush === undefined) return;

        yield* begin();
        yield* db.saveAudit(auditRecord("duplicate-id", 300));
        yield* db.saveSnapshot(snapshot(300));
        yield* db.saveAudit(auditRecord("duplicate-id", 301));
        const result = yield* flush().pipe(Effect.result);
        expect(result._tag).toBe("Failure");
        expect(yield* db.getRecentAudit(10)).toHaveLength(0);
        expect(
          yield* db.getSnapshots("BatchPool11111111111111111111111111111111111", 0, 400),
        ).toHaveLength(0);

        // Batch state is clean after a failed flush: next save persists normally.
        yield* db.saveAudit(auditRecord("fresh-id", 400));
        expect(yield* db.getRecentAudit(10)).toHaveLength(1);
      }),
      layer,
    );
  });
});
