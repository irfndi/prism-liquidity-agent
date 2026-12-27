import { describe, it, expect } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";

function run<T, E, R>(effect: Effect.Effect<T, E, R>, layer: Layer.Layer<R, never, never>): T {
  return Effect.runSync(Effect.provide(effect, layer));
}

function positionFinancialDefaults(
  depositedUsd: number | undefined,
  currentValueUsd: number | undefined,
  highestValueUsd: number | null | undefined,
  trailingStopThreshold: number | null | undefined,
  lastRebalanceAt: number | undefined,
) {
  return {
    depositedUsd: depositedUsd ?? 1000,
    currentValueUsd: currentValueUsd ?? 1000,
    highestValueUsd: highestValueUsd ?? null,
    trailingStopThreshold: trailingStopThreshold ?? null,
    lastRebalanceAt: lastRebalanceAt ?? 0,
  };
}

function positionSignalDefaults(
  paperExitedAt: number | null | undefined,
  entrySignalTimestamp: number | null | undefined,
  entrySignalSnapshotId: number | null | undefined,
) {
  return {
    paperExitedAt: paperExitedAt ?? null,
    entrySignalTimestamp: entrySignalTimestamp ?? null,
    entrySignalSnapshotId: entrySignalSnapshotId ?? null,
  };
}

function makePosition(
  overrides: Partial<{
    positionId: string;
    poolAddress: string;
    positionPubKey: string | null;
    depositedUsd: number;
    currentValueUsd: number;
    highestValueUsd: number | null;
    trailingStopThreshold: number | null;
    lastRebalanceAt: number;
    paperExitedAt: number | null;
    entrySignalTimestamp: number | null;
    entrySignalSnapshotId: number | null;
    settlementCloseSolProceedsUsd: number | null;
    settlementDirectLegProceedsUsd: number | null;
  }> = {},
) {
  const poolAddress = overrides.poolAddress ?? "Pool111111111111111111111111111111111111111";
  const positionPubKey = overrides.positionPubKey ?? null;
  return {
    positionId: overrides.positionId ?? positionPubKey ?? `paper-${poolAddress}`,
    poolAddress,
    positionPubKey,
    ...positionFinancialDefaults(
      overrides.depositedUsd,
      overrides.currentValueUsd,
      overrides.highestValueUsd,
      overrides.trailingStopThreshold,
      overrides.lastRebalanceAt,
    ),
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    activeBinId: 5000,
    lowerBinId: 4980,
    upperBinId: 5020,
    timestamp: Date.now(),
    outOfRangeSince: null,
    oorCycleCount: 0,
    lastFeeClaimAt: Date.now(),
    ...positionSignalDefaults(
      overrides.paperExitedAt,
      overrides.entrySignalTimestamp,
      overrides.entrySignalSnapshotId,
    ),
    entryPriceUsd: null,
    entryAmountXUsd: null,
    entryAmountYUsd: null,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    closedAt: null,
    realizedPnlUsd: null,
    settlementCloseSolProceedsUsd: overrides.settlementCloseSolProceedsUsd ?? null,
    settlementDirectLegProceedsUsd: overrides.settlementDirectLegProceedsUsd ?? null,
  };
}

describe("DbService — positions", () => {
  function makeLayer() {
    return DbLive(":memory:");
  }

  it("saves and retrieves a position", () => {
    const layer = makeLayer();
    const pos = makePosition();

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(pos);
        const retrieved = yield* db.getPosition(pos.positionId);
        expect(retrieved).not.toBeNull();
        expect(retrieved!.depositedUsd).toBe(1000);
        expect(retrieved!.tokenXSymbol).toBe("SOL");
      }),
      layer,
    );
  });

  it("round-trips fallen-angel lifecycle fields", () => {
    const layer = makeLayer();
    const pos = makePosition({
      positionId: "paper-FA1",
      poolAddress: "pool-fa",
      positionPubKey: null,
    });

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition({
          ...pos,
          positionMode: "fallen-angel",
          tpLadderJson: '{"rungs":[{"targetPrice":115,"fraction":0.4}]}',
          invalidationStopPrice: 75,
        });
        const retrieved = yield* db.getPosition(pos.positionId);
        expect(retrieved!.positionMode).toBe("fallen-angel");
        expect(retrieved!.tpLadderJson).toContain("targetPrice");
        expect(retrieved!.invalidationStopPrice).toBe(75);
      }),
      layer,
    );
  });

  it("defaults fallen-angel fields to null for legacy rows", () => {
    const layer = makeLayer();
    const pos = makePosition();

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(pos);
        const retrieved = yield* db.getPosition(pos.positionId);
        expect(retrieved!.positionMode).toBeNull();
        expect(retrieved!.tpLadderJson).toBeNull();
        expect(retrieved!.invalidationStopPrice).toBeNull();
      }),
      layer,
    );
  });
  it("round-trips SOL-denominated fields (AX-R): entry price, close SOL, COALESCE guard", () => {
    const layer = makeLayer();
    const pos = makePosition({
      positionId: "paper-SOL1",
      poolAddress: "pool-sol",
      settlementCloseSolProceedsUsd: null,
    });

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition({
          ...pos,
          entrySolPriceUsd: 66.5,
          settlementCloseSolProceedsUsd: 19.34,
        });
        // A later periodic save without the SOL stamp must not wipe it
        // (COALESCE upsert, same as entry_price_usd).
        yield* db.savePosition(pos);
        const open = yield* db.getPosition(pos.positionId);
        expect(open!.entrySolPriceUsd).toBe(66.5);
        expect(open!.settlementCloseSolProceedsUsd).toBe(19.34);
        expect(open!.realizedPnlSol).toBeNull();
        // Close with the SOL twin; both denominations persist on the row.
        yield* db.closePosition(pos.positionId, 1.0488, 0);
        const closed = yield* db.getClosedPositions();
        expect(closed).toHaveLength(1);
        expect(closed[0]!.realizedPnlUsd).toBeCloseTo(1.0488, 6);
        expect(closed[0]!.realizedPnlSol).toBe(0);
        expect(closed[0]!.entrySolPriceUsd).toBe(66.5);
      }),
      layer,
    );
  });

  it("persists the cost-basis settlement value on close and preserves the stored value when omitted", () => {
    const layer = makeLayer();
    const staleClose = makePosition({
      positionId: "paper-cost-basis",
      poolAddress: "pool-cost-basis",
      currentValueUsd: 37.5,
    });
    const freshClose = makePosition({
      positionId: "paper-fresh-mark",
      poolAddress: "pool-fresh-mark",
      currentValueUsd: 55,
    });

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(staleClose);
        yield* db.savePosition(freshClose);
        // A stale-input paper close settles at cost basis; the closed ledger
        // row must carry that same value, not the cached mark the refresh
        // already persisted.
        yield* db.closePosition(staleClose.positionId, -1, null, 100);
        // Fresh closes keep the stored mark.
        yield* db.closePosition(freshClose.positionId, 2);
        const closed = yield* db.getClosedPositions();
        const byId = new Map(closed.map((position) => [position.positionId, position]));
        expect(byId.get(staleClose.positionId)!.currentValueUsd).toBe(100);
        expect(byId.get(freshClose.positionId)!.currentValueUsd).toBe(55);
      }),
      layer,
    );
  });

  it("defaults SOL-denominated fields to null for legacy rows", () => {
    const layer = makeLayer();
    const pos = makePosition();

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(pos);
        const retrieved = yield* db.getPosition(pos.positionId);
        expect(retrieved!.entrySolPriceUsd).toBeNull();
        expect(retrieved!.realizedPnlSol).toBeNull();
      }),
      layer,
    );
  });

  it("round-trips settlement direct-leg proceeds (v39) with the COALESCE guard", () => {
    const layer = makeLayer();
    const pos = makePosition({
      positionId: "paper-DL1",
      poolAddress: "pool-dl",
      settlementCloseSolProceedsUsd: 0,
      settlementDirectLegProceedsUsd: null,
    });

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition({ ...pos, settlementDirectLegProceedsUsd: 7.94394 });
        // A later periodic save without the stamp must not wipe it.
        yield* db.savePosition(pos);
        const retrieved = yield* db.getPosition(pos.positionId);
        expect(retrieved!.settlementDirectLegProceedsUsd).toBeCloseTo(7.94394, 8);
        expect(retrieved!.settlementCloseSolProceedsUsd).toBe(0);
      }),
      layer,
    );
  });

  it("defaults settlement direct-leg proceeds to null for legacy rows", () => {
    const layer = makeLayer();
    const pos = makePosition();

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(pos);
        const retrieved = yield* db.getPosition(pos.positionId);
        expect(retrieved!.settlementDirectLegProceedsUsd).toBeNull();
      }),
      layer,
    );
  });

  it("upserts on duplicate position id", () => {
    const layer = makeLayer();
    const pos1 = makePosition({ depositedUsd: 1000 });
    const pos2 = makePosition({ depositedUsd: 2000 });

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(pos1);
        yield* db.savePosition(pos2);
        const retrieved = yield* db.getPosition(pos1.positionId);
        expect(retrieved!.depositedUsd).toBe(2000);
      }),
      layer,
    );
  });

  it("returns null for missing position", () => {
    const layer = makeLayer();

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const retrieved = yield* db.getPosition("missing");
        expect(retrieved).toBeNull();
      }),
      layer,
    );
  });

  it("returns all positions", () => {
    const layer = makeLayer();

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(makePosition({ poolAddress: "pool1" }));
        yield* db.savePosition(makePosition({ poolAddress: "pool2" }));
        const all = yield* db.getAllPositions();
        expect(all).toHaveLength(2);
      }),
      layer,
    );
  });

  it("deletes a position", () => {
    const layer = makeLayer();
    const pos = makePosition();

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(pos);
        yield* db.deletePosition(pos.positionId);
        const retrieved = yield* db.getPosition(pos.positionId);
        expect(retrieved).toBeNull();
      }),
      layer,
    );
  });

  it("updates position value", () => {
    const layer = makeLayer();
    const pos = makePosition({ currentValueUsd: 1000 });

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(pos);
        yield* db.updatePositionValue(pos.positionId, 1200, 1300);
        const retrieved = yield* db.getPosition(pos.positionId);
        expect(retrieved!.currentValueUsd).toBe(1200);
        expect(retrieved!.highestValueUsd).toBe(1300);
      }),
      layer,
    );
  });

  it("updates position value without highest", () => {
    const layer = makeLayer();
    const pos = makePosition();

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(pos);
        yield* db.updatePositionValue(pos.positionId, 900);
        const retrieved = yield* db.getPosition(pos.positionId);
        expect(retrieved!.currentValueUsd).toBe(900);
        expect(retrieved!.highestValueUsd).toBeNull();
      }),
      layer,
    );
  });

  it("persists highestValueUsd and trailingStopThreshold", () => {
    const layer = makeLayer();
    const pos = makePosition({ highestValueUsd: 1500, trailingStopThreshold: 0.1 });

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(pos);
        const retrieved = yield* db.getPosition(pos.positionId);
        expect(retrieved!.highestValueUsd).toBe(1500);
        expect(retrieved!.trailingStopThreshold).toBe(0.1);
      }),
      layer,
    );
  });

  it("persists lastRebalanceAt", () => {
    const layer = makeLayer();
    const pos = makePosition({ lastRebalanceAt: 12345678 });

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(pos);
        const retrieved = yield* db.getPosition(pos.positionId);
        expect(retrieved!.lastRebalanceAt).toBe(12345678);
      }),
      layer,
    );
  });

  it("does not resurrect a closed position from a stale open snapshot", () => {
    const layer = makeLayer();
    const pos = makePosition({ positionId: "paper-closed", poolAddress: "pool-closed" });

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(pos);
        yield* db.closePosition(pos.positionId, 12.5, 0.25);
        yield* db.savePosition({ ...pos, currentValueUsd: 77 });
        const retrieved = yield* db.getPosition(pos.positionId);
        expect(retrieved!.closedAt).not.toBeNull();
        expect(retrieved!.realizedPnlUsd).toBeCloseTo(12.5, 6);
        expect(retrieved!.realizedPnlSol).toBeCloseTo(0.25, 6);
      }),
      layer,
    );
  });

  it("refuses to mark a closed position pending verification", () => {
    const layer = makeLayer();
    const pos = makePosition({
      positionId: "paper-closed-pending",
      poolAddress: "pool-closed-pending",
    });

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(pos);
        yield* db.closePosition(pos.positionId, -1);
        const marked = yield* db.markClosePendingVerification(pos.positionId, 123).pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        );
        expect(marked).toBe(false);
        expect(yield* db.getPendingCloseVerificationPositions()).toEqual([]);
      }),
      layer,
    );
  });
});

describe("position_events EXIT uniqueness", () => {
  it("keeps only the first EXIT event for a position", () => {
    const layer = DbLive(":memory:");
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const baseEvent = {
          poolAddress: "pool-exit-unique",
          positionPubKey: "pos-exit-unique",
          positionId: "pos-exit-unique",
          event: "EXIT" as const,
          valueUsd: 100,
          feesUsd: null,
          price: 1,
          metadata: null,
          createdAt: 1000,
        };
        yield* db.savePositionEvent({ ...baseEvent, id: "exit-1" });
        yield* db
          .savePositionEvent({ ...baseEvent, id: "exit-2", createdAt: 2000 })
          .pipe(Effect.catch(() => Effect.void));
        const events = yield* db.getPositionEventsByPosition("pos-exit-unique");
        expect(events.filter((e) => e.event === "EXIT")).toHaveLength(1);
      }),
      layer,
    );
  });
});
