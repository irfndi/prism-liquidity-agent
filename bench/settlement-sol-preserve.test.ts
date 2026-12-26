import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { makePosition } from "./helpers.js";

describe("finalizeSettlementGroup SOL preservation", () => {
  it("keeps a previously booked realized_pnl_sol when finalization/actualization has no live SOL price", async () => {
    const out = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.savePosition(
            makePosition({
              positionId: "sol-preserve",
              positionPubKey: "sol-preserve",
              poolAddress: "PoolSolPreserve11111111111111111111111111111",
              closedAt: 2_000,
              realizedPnlUsd: 1.9,
              realizedPnlSol: 0.42,
            }),
          );
          // Finalization while the live cycle SOL price is unavailable passes
          // null: the earlier exit-time SOL figure must not be wiped.
          yield* db.finalizeSettlementGroup({
            positionId: "sol-preserve",
            realizedPnlUsd: 1.9,
            realizedPnlSol: null,
            jobIds: [],
            finalizedAt: 3_000,
            signalSnapshotId: null,
          });
          const afterFinalize = yield* db.getPosition("sol-preserve");
          // Actualization with a null SOL target likewise preserves it.
          yield* db.finalizeSettlementGroup({
            positionId: "sol-preserve",
            realizedPnlUsd: 2.1,
            realizedPnlSol: null,
            jobIds: [],
            finalizedAt: 4_000,
            signalSnapshotId: null,
            settlementActualization: {
              fromUsd: 1.9,
              toUsd: 2.1,
              fromSol: 0.42,
              toSol: null,
              residualModeledCostsUsd: 0,
              negativeResidual: false,
            },
          });
          const afterNullActualize = yield* db.getPosition("sol-preserve");
          // A measured SOL figure still replaces the old value.
          yield* db.finalizeSettlementGroup({
            positionId: "sol-preserve",
            realizedPnlUsd: 2.1,
            realizedPnlSol: 0.37,
            jobIds: [],
            finalizedAt: 5_000,
            signalSnapshotId: null,
          });
          const afterMeasured = yield* db.getPosition("sol-preserve");
          return { afterFinalize, afterNullActualize, afterMeasured };
        }),
        DbLive(":memory:"),
      ),
    );

    expect(out.afterFinalize?.realizedPnlSol).toBe(0.42);
    expect(out.afterNullActualize?.realizedPnlSol).toBe(0.42);
    expect(out.afterMeasured?.realizedPnlSol).toBe(0.37);
  });
});
