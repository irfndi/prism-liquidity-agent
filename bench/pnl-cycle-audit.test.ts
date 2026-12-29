/**
 * Per-cycle runtime ledger invariant (the cycle-end audit in program.ts).
 *
 * Failure modes covered:
 *  1. the since-window excludes closes from before the window (bounded cost
 *     AND no re-alarming on history),
 *  2. a close whose stored realized disagrees with its stored legs (drift)
 *     inside the window is flagged with the exact gap,
 *  3. a consistent close inside the window audits clean,
 *  4. a live close without measured entry overhead is rent-unaccounted,
 *  5. an unpriced close (realized NULL) is "unpriced", never drift — the
 *     cycle alarm must not fire on it,
 *  6. a window starting after the close sees nothing,
 *  7. auditRecentCloses on an empty DB returns zeros and never fails.
 */
import { describe, expect, it } from "vitest";
import { Database } from "bun:sqlite";
import * as Effect from "effect/Effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import {
  auditRows,
  pnlAuditAlarmFindings,
  readClosedPositionsSince,
  RENT_BASIS_EPOCH_MS,
  type AuditRow,
  type PnlAudit,
} from "../engine/pnl-audit.js";

/** Unwrap a successful audit; null means the read failed (DbLive contract). */
function mustAudit(audit: PnlAudit | null): PnlAudit {
  if (audit === null) throw new Error("expected a successful audit, got failure null");
  return audit;
}
import { hasMeasuredVolume, withDerivedProvenance } from "../engine/types.js";
import { measuredFeesReplay } from "../engine/fee-known-replay.js";
import { makePosition } from "./helpers.js";

const T0 = RENT_BASIS_EPOCH_MS + 86_400_000;

function makeRawDb(): Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE positions (
      position_id TEXT PRIMARY KEY, closed_at INTEGER, position_pubkey TEXT,
      deposited_usd REAL, realized_pnl_usd REAL, entry_overhead_usd REAL,
      cumulative_fees_claimed_usd REAL, cumulative_rewards_claimed_usd REAL
    );
    CREATE TABLE position_events (
      id TEXT PRIMARY KEY, pool_address TEXT, position_id TEXT, event TEXT,
      value_usd REAL, fees_usd REAL, metadata TEXT, created_at INTEGER
    );
  `);
  return db;
}

function seedClose(
  db: Database,
  id: string,
  closedAt: number,
  realized: number | null,
  overhead: number | null,
): void {
  const realizedSql = realized === null ? "NULL" : String(realized);
  const overheadSql = overhead === null ? "NULL" : String(overhead);
  db.exec(`
    INSERT INTO positions VALUES ('${id}', ${closedAt}, 'pub-${id}', 100, ${realizedSql}, ${overheadSql}, 0.0, 0.0);
    INSERT INTO position_events VALUES ('e-${id}', 'pool', '${id}', 'EXIT', 101, NULL, '{"modeledCostsUsd":0}', 1);
  `);
}

describe("readClosedPositionsSince window", () => {
  it("includes closes at/after the bound and excludes earlier ones", () => {
    const db = makeRawDb();
    seedClose(db, "old", T0, 1, 1);
    seedClose(db, "new", T0 + 60_000, 1, 1);
    expect(
      readClosedPositionsSince(db, T0)
        .map((r) => r.positionId)
        .sort(),
    ).toEqual(["new", "old"]);
    expect(readClosedPositionsSince(db, T0 + 60_000).map((r) => r.positionId)).toEqual(["new"]);
    expect(readClosedPositionsSince(db, T0 + 60_001)).toHaveLength(0);
    db.close();
  });

  it("flags drift only inside the window", () => {
    const db = makeRawDb();
    // derived = 101 - 100 = 1; stored 999 -> drift 998.
    seedClose(db, "bad-old", T0, 999, 1);
    seedClose(db, "bad-new", T0 + 60_000, 999, 1);
    const audit = auditRows(readClosedPositionsSince(db, T0 + 60_000));
    expect(audit.counts.drift).toBe(1);
    expect(audit.findings[0]?.positionId).toBe("bad-new");
    expect(audit.findings[0]?.driftUsd).toBeCloseTo(998, 9);
    db.close();
  });
});

describe("DbLive.auditRecentCloses (the cycle-end invariant)", () => {
  const layer = DbLive(":memory:");

  const run = <A>(effect: Effect.Effect<A, Error, DbService>) =>
    Effect.runPromise(effect.pipe(Effect.provide(layer)));

  it("flags a drifted close written through the real DbService writers", async () => {
    const audit = await run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePosition({
            positionId: "p-drift",
            positionPubKey: "PubDrift111",
            depositedUsd: 100,
            entryOverheadUsd: 1,
          }),
        );
        yield* db.savePositionEvent({
          id: "e-drift",
          poolAddress: "Pool111111111111111111111111111111111111111",
          positionPubKey: "PubDrift111",
          positionId: "p-drift",
          event: "EXIT",
          valueUsd: 101,
          feesUsd: null,
          price: null,
          metadata: { modeledCostsUsd: 0 },
          createdAt: 1,
        });
        yield* db.closePosition("p-drift", 999);
        const recent = db.auditRecentCloses;
        if (!recent) throw new Error("DbLive must provide auditRecentCloses");
        return mustAudit(yield* recent(0));
      }),
    );
    expect(audit.counts.drift).toBe(1);
    expect(audit.findings[0]?.driftUsd).toBeCloseTo(998, 9);
    expect(audit.counts["rent-unaccounted"]).toBe(0);
  });

  it("passes a consistent close and windows out history", async () => {
    const audit = await run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePosition({
            positionId: "p-ok",
            positionPubKey: "PubOk111",
            depositedUsd: 100,
            entryOverheadUsd: 1,
          }),
        );
        yield* db.savePositionEvent({
          id: "e-ok",
          poolAddress: "Pool111111111111111111111111111111111111111",
          positionPubKey: "PubOk111",
          positionId: "p-ok",
          event: "EXIT",
          valueUsd: 101,
          feesUsd: null,
          price: null,
          metadata: { modeledCostsUsd: 0 },
          createdAt: 1,
        });
        yield* db.closePosition("p-ok", 1);
        const recent = db.auditRecentCloses;
        if (!recent) throw new Error("DbLive must provide auditRecentCloses");
        const inWindow = mustAudit(yield* recent(0));
        const futureWindow = mustAudit(yield* recent(Date.now() + 60_000));
        return { inWindow, futureWindow };
      }),
    );
    expect(audit.inWindow.counts.ok).toBe(1);
    expect(audit.inWindow.counts.drift).toBe(0);
    expect(audit.futureWindow.closedCount).toBe(0);
  });

  it("classifies a live close without entry overhead as rent-unaccounted, and an unpriced close as unpriced (not drift)", async () => {
    const audit = await run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePosition({
            positionId: "p-rent",
            positionPubKey: "PubRent111",
            depositedUsd: 100,
            entryOverheadUsd: null,
          }),
        );
        yield* db.savePositionEvent({
          id: "e-rent",
          poolAddress: "Pool111111111111111111111111111111111111111",
          positionPubKey: "PubRent111",
          positionId: "p-rent",
          event: "EXIT",
          valueUsd: 101,
          feesUsd: null,
          price: null,
          metadata: { modeledCostsUsd: 0 },
          createdAt: 1,
        });
        yield* db.closePosition("p-rent", 1);
        yield* db.savePosition(
          makePosition({
            positionId: "paper-unpriced",
            depositedUsd: 50,
            entryOverheadUsd: 0,
          }),
        );
        yield* db.closePosition("paper-unpriced", null);
        const recent = db.auditRecentCloses;
        if (!recent) throw new Error("DbLive must provide auditRecentCloses");
        return mustAudit(yield* recent(0));
      }),
    );
    expect(audit.counts["rent-unaccounted"]).toBe(1);
    expect(audit.counts.unpriced).toBe(1);
    expect(audit.counts.drift).toBe(0);
  });

  it("returns zeros on an empty DB and never fails", async () => {
    const audit = await run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const recent = db.auditRecentCloses;
        if (!recent) throw new Error("DbLive must provide auditRecentCloses");
        return mustAudit(yield* recent(0));
      }),
    );
    expect(audit.closedCount).toBe(0);
    expect(audit.counts.drift).toBe(0);
  });
});

describe("pnlAuditAlarmFindings (the cycle-end alarm condition)", () => {
  function auditRow(overrides: Partial<AuditRow> = {}): AuditRow {
    return {
      positionId: "p1",
      closedAt: T0,
      positionPubKey: "pub",
      depositedUsd: 100,
      realizedPnlUsd: 1,
      entryOverheadUsd: 1,
      withdrawnUsd: 101,
      modeledCostsUsd: 0,
      feesUsd: 0,
      rewardsUsd: 0,
      sweepFeeUsd: 0,
      ...overrides,
    };
  }

  it("alarms on drift and rent-unaccounted, never on ok or unpriced", () => {
    const audit = auditRows([
      auditRow({ positionId: "ok" }),
      auditRow({ positionId: "drift", realizedPnlUsd: 999 }),
      auditRow({ positionId: "rent", entryOverheadUsd: null }),
      auditRow({ positionId: "unpriced", realizedPnlUsd: null, withdrawnUsd: null }),
    ]);
    const alarm = pnlAuditAlarmFindings(audit);
    expect(alarm.map((f) => f.positionId).sort()).toEqual(["drift", "rent"]);
    expect(alarm.map((f) => f.status).sort()).toEqual(["drift", "rent-unaccounted"]);
  });

  it("is empty when every close audits clean", () => {
    expect(pnlAuditAlarmFindings(auditRows([auditRow()]))).toHaveLength(0);
    expect(pnlAuditAlarmFindings(auditRows([]))).toHaveLength(0);
  });
});

describe("withDerivedProvenance (legacy persisted metrics)", () => {
  interface LegacyExtra {
    readonly feeIlRatioKnown?: boolean;
    readonly volumeAuthenticityKnown?: boolean;
    readonly provenance?: string;
  }
  // SAFETY: fixtures intentionally omit provenance / carry legacy booleans to
  // mirror pre-provenance audit-trail JSON rows; the cast feeds
  // withDerivedProvenance, which only reads the legacy flags defensively.
  const legacy = (extra: LegacyExtra) =>
    ({
      pool: {},
      binArray: {},
      tvlVelocity: 0,
      feeIlRatio: 1,
      volumeAuthenticity: 0.9,
      binUtilization: 0.5,
      binUtilizationKnown: true,
      farmAprPct: null,
      ...extra,
    }) as never;

  it("derives datapi from the legacy fee flag, geckoterminal from volume only", () => {
    const datapi = withDerivedProvenance(
      legacy({ feeIlRatioKnown: true, volumeAuthenticityKnown: true }),
    );
    expect(datapi.provenance).toBe("datapi");
    expect(datapi.feesMeasured === true || measuredFeesReplay(datapi.provenance)).toBe(true);
    const gecko = withDerivedProvenance(
      legacy({ feeIlRatioKnown: false, volumeAuthenticityKnown: true }),
    );
    expect(gecko.provenance).toBe("geckoterminal");
    expect(hasMeasuredVolume(gecko)).toBe(true);
    expect(gecko.feesMeasured === true || measuredFeesReplay(gecko.provenance)).toBe(false);
    const neither = withDerivedProvenance(
      legacy({ feeIlRatioKnown: false, volumeAuthenticityKnown: false }),
    );
    expect(neither.provenance).toBe("heuristic");
  });

  it("passes modern rows through untouched", () => {
    const modern = withDerivedProvenance(legacy({ provenance: "geckoterminal" }));
    expect(modern.provenance).toBe("geckoterminal");
  });
});
