import { Database } from "bun:sqlite";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import {
  creditManualExitSweep,
  manualCloseAccounting,
  recordManualExitEvent,
} from "../cli/close.js";
import { closeExternallyAbsent } from "../engine/cycle/position-reconcile.js";
import { DbLive } from "../engine/db-service.js";
import { auditRows, readClosedPositions } from "../engine/pnl-audit.js";
import { DbService } from "../engine/services.js";
import { makePosition } from "./helpers.js";

const EXIT_SIG =
  "4nkFiA4m8vJN5HTq3XhbBhYeefW9wUS7CP3zwB9PGpTV7X7mCogK4m53g6vii2FnSEUSrqw21bSAVmezeZDp2XMj";
const ENTRY_SOL_PRICE = 60;
const EXIT_SOL_PRICE = 50;

function closeFixture(overrides: { entryOverheadUsd?: number | null } = {}) {
  const pos = makePosition({
    positionId: "manual-close-pos",
    positionPubKey: "HS27YwHUKPhtHVb1Bae6ScyUcYVT2RyWrxvQFkN94rcU",
    depositedUsd: 50.02276034765753,
    entryOverheadUsd:
      overrides.entryOverheadUsd === undefined ? 1.2959545621783803 : overrides.entryOverheadUsd,
    entrySolPriceUsd: ENTRY_SOL_PRICE,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    cumulativeFeesClaimedSol: 0,
    cumulativeRewardsClaimedSol: 0,
  });
  const result = {
    txSignature: EXIT_SIG,
    txSignatures: [EXIT_SIG],
    withdrawnUsd: 49.50144384300873,
    grossWithdrawnUsd: 50.79739840518711,
    entryOverheadUsd: pos.entryOverheadUsd ?? null,
    sweptRewards: [],
  };
  const config = {
    runnerSwapCostPct: 0.005,
    harvestTxCostUsdEst: 0.001,
    feeCaptureHarvestCostUsd: 0,
    solPriceUsd: EXIT_SOL_PRICE,
  };
  return { pos, result, config };
}

async function closeInMemory(overrides: { entryOverheadUsd?: number | null } = {}) {
  const { pos, result, config } = closeFixture(overrides);
  const accounting = manualCloseAccounting(pos, result, config);
  return Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(pos);
      yield* db.closePosition(pos.positionId, accounting.realizedPnlUsd, accounting.realizedPnlSol);
      yield* recordManualExitEvent(db, pos, result, accounting, EXIT_SOL_PRICE, 0.000175);
      const events = yield* db.getPositionEvents(pos.poolAddress, 10);
      const rawDb = db.db;
      if (!(rawDb instanceof Database)) throw new Error("expected SQLite database");
      const audit = auditRows(readClosedPositions(rawDb));
      return { accounting, events, audit };
    }).pipe(Effect.provide(DbLive(":memory:"))),
  );
}

describe("manual prism close EXIT event", () => {
  it("records a trusted EXIT event so audit-pnl sees drift 0 instead of unpriced", async () => {
    const { accounting, events, audit } = await closeInMemory();
    expect(accounting.pricingUnresolved).toBe(false);
    expect(accounting.realizedPnlUsd).not.toBeNull();
    expect(events.filter((e) => e.event === "EXIT")).toHaveLength(1);
    expect(audit.findings).toHaveLength(1);
    expect(audit.findings[0]).toMatchObject({
      positionId: "manual-close-pos",
      status: "ok",
      driftUsd: 0,
      classification: "economic",
    });
    expect(audit.economicClosedCount).toBe(1);
    expect(audit.reportedUsd).toBeCloseTo(accounting.realizedPnlUsd ?? Number.NaN, 8);
    expect(audit.adjustedUsd).toBeCloseTo(accounting.realizedPnlUsd ?? Number.NaN, 8);
  });

  it("does not let a later chain-absent reconcile overwrite the manual close realized", async () => {
    const { pos, result, config } = closeFixture();
    const accounting = manualCloseAccounting(pos, result, config);
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(pos);
        yield* db.closePosition(
          pos.positionId,
          accounting.realizedPnlUsd,
          accounting.realizedPnlSol,
        );
        yield* recordManualExitEvent(db, pos, result, accounting, EXIT_SOL_PRICE, 0.000175);
        const closed = yield* closeExternallyAbsent(db, pos, "cycle");
        const row = yield* db.getPosition(pos.positionId);
        return { closed, row };
      }).pipe(Effect.provide(DbLive(":memory:"))),
    );
    expect(outcome.closed).toBe(true);
    expect(outcome.row?.closedAt).not.toBeNull();
    expect(outcome.row?.realizedPnlUsd).toBeCloseTo(accounting.realizedPnlUsd ?? Number.NaN, 8);
    expect(outcome.row?.realizedPnlSol).toBeCloseTo(accounting.realizedPnlSol ?? Number.NaN, 8);
  });

  it("credits swept fees/rewards and writes sweep CLAIM events without audit drift", async () => {
    const { pos, result, config } = closeFixture();
    const withSweep = {
      ...result,
      withdrawnUsd: result.withdrawnUsd + 0.5,
      grossWithdrawnUsd: result.grossWithdrawnUsd + 0.5,
      pendingFeeUsd: 0.5,
      pendingFeeXAtomic: "1000000",
      pendingFeeYAtomic: "0",
      sweptRewards: [{ mint: "RewardMint111", amountAtomic: 1000, amountUsd: 0.25 }],
    };
    const accounting = manualCloseAccounting(pos, withSweep, config);
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(pos);
        const changed = yield* creditManualExitSweep(db, pos, withSweep, EXIT_SOL_PRICE, 0.000175);
        if (changed) yield* db.savePosition(pos);
        yield* db.closePosition(
          pos.positionId,
          accounting.realizedPnlUsd,
          accounting.realizedPnlSol,
        );
        yield* recordManualExitEvent(db, pos, withSweep, accounting, EXIT_SOL_PRICE, 0.000175);
        const closed = yield* db.getPosition(pos.positionId);
        const events = yield* db.getPositionEvents(pos.poolAddress, 20);
        const claims = yield* db.getUnreportedFeeClaims();
        const rawDb = db.db;
        if (!(rawDb instanceof Database)) throw new Error("expected SQLite database");
        const audit = auditRows(readClosedPositions(rawDb));
        return { changed, closed, events, claims, audit };
      }).pipe(Effect.provide(DbLive(":memory:"))),
    );
    expect(outcome.changed).toBe(true);
    expect(outcome.events.filter((e) => e.event === "CLAIM")).toHaveLength(2);
    expect(outcome.claims).toHaveLength(1);
    expect(outcome.claims[0]?.txSignature).toBe("exit-sweep:manual-close-pos");
    expect(outcome.closed?.cumulativeFeesClaimedUsd).toBeCloseTo(0.5, 8);
    expect(outcome.closed?.cumulativeRewardsClaimedUsd).toBeCloseTo(0.25, 8);
    expect(outcome.audit.findings[0]).toMatchObject({ status: "ok", driftUsd: 0 });
    expect(outcome.audit.reportedUsd).toBeCloseTo(accounting.realizedPnlUsd ?? Number.NaN, 8);
    expect(outcome.audit.adjustedUsd).toBeCloseTo(accounting.realizedPnlUsd ?? Number.NaN, 8);
  });

  it("writes the unpriced provenance when entry overhead was never measured", async () => {
    const { accounting, events, audit } = await closeInMemory({ entryOverheadUsd: null });
    expect(accounting.realizedPnlUsd).toBeNull();
    const exit = events.find((e) => e.event === "EXIT");
    expect(exit).toBeDefined();
    const metadata: unknown = JSON.parse(exit?.metadata ?? "{}");
    expect(metadata).toMatchObject({ pricing: "rentUnresolved", txSignature: EXIT_SIG });
    expect(audit.findings[0]).toMatchObject({ status: "unpriced", classification: "economic" });
  });
});
