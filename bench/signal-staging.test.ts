import { describe, it, expect } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { createDatabase } from "../engine/db.js";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { computeSignalLift } from "../engine/strategy-service.js";
import type { SignalSnapshot } from "../engine/types.js";
import { MAX_SUPPORTED_DB_MIGRATION_VERSION } from "../engine/harness-contracts.js";

function makeLayer() {
  return DbLive(":memory:");
}

function run<T, R>(effect: Effect.Effect<T, Error, R>, layer: Layer.Layer<R, never, never>): T {
  return Effect.runSync(Effect.provide(effect, layer));
}

function makeSnapshot(overrides: Partial<SignalSnapshot> = {}): SignalSnapshot {
  return {
    poolAddress: "Pool111111111111111111111111111111111111111",
    timestamp: Date.now(),
    feeIlRatio: 1.5,
    volumeAuthenticity: 0.85,
    binUtilization: 0.6,
    tvlUsd: 100_000,
    tvlVelocity: -0.05,
    volatilityStddev: 2.5,
    binStep: 10,
    action: "ENTER",
    confidence: 0.75,
    ...overrides,
  };
}

// ─── saveSignalSnapshot + getSignalSnapshots ────────────────────────────────

describe("Signal staging", () => {
  it("saves and retrieves a snapshot by pool and time range", () => {
    const layer = makeLayer();
    const snapshot = makeSnapshot({ timestamp: 1_000_000 });

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveSignalSnapshot(snapshot);
        const results = yield* db.getSignalSnapshots(snapshot.poolAddress, 0, 2_000_000);
        expect(results).toHaveLength(1);
        expect(results[0]!.poolAddress).toBe(snapshot.poolAddress);
        expect(results[0]!.timestamp).toBe(snapshot.timestamp);
        expect(results[0]!.feeIlRatio).toBe(snapshot.feeIlRatio);
        expect(results[0]!.action).toBe(snapshot.action);
        expect(results[0]!.outcomePnlUsd).toBeNull();
        expect(results[0]!.outcomeRecordedAt).toBeNull();
      }),
      layer,
    );
  });

  it("returns empty array when no snapshots match the time range", () => {
    const layer = makeLayer();
    const snapshot = makeSnapshot({ timestamp: 5_000_000 });

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveSignalSnapshot(snapshot);
        const results = yield* db.getSignalSnapshots(snapshot.poolAddress, 0, 1_000_000);
        expect(results).toHaveLength(0);
      }),
      layer,
    );
  });

  it("returns empty array for a different pool address", () => {
    const layer = makeLayer();
    const snapshot = makeSnapshot({ timestamp: 1_000_000 });

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveSignalSnapshot(snapshot);
        const results = yield* db.getSignalSnapshots(
          "DifferentPool11111111111111111111111111111111",
          0,
          2_000_000,
        );
        expect(results).toHaveLength(0);
      }),
      layer,
    );
  });

  it("returns multiple snapshots ordered by timestamp ascending", () => {
    const layer = makeLayer();

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveSignalSnapshot(makeSnapshot({ timestamp: 3_000_000 }));
        yield* db.saveSignalSnapshot(makeSnapshot({ timestamp: 1_000_000 }));
        yield* db.saveSignalSnapshot(makeSnapshot({ timestamp: 2_000_000 }));
        const results = yield* db.getSignalSnapshots(
          "Pool111111111111111111111111111111111111111",
          0,
          4_000_000,
        );
        expect(results).toHaveLength(3);
        expect(results[0]!.timestamp).toBe(1_000_000);
        expect(results[1]!.timestamp).toBe(2_000_000);
        expect(results[2]!.timestamp).toBe(3_000_000);
      }),
      layer,
    );
  });

  // ─── recordSignalOutcome + getRecentOutcomes ──────────────────────────────

  it("records an outcome and retrieves it via getRecentOutcomes", () => {
    const layer = makeLayer();
    const snapshot = makeSnapshot({ timestamp: 1_000_000 });

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const id = yield* db.saveSignalSnapshot(snapshot);
        yield* db.recordSignalOutcome(id, 42.5);
        const outcomes = yield* db.getRecentOutcomes(10);
        expect(outcomes).toHaveLength(1);
        expect(outcomes[0]!.outcomePnlUsd).toBe(42.5);
        expect(outcomes[0]!.outcomeRecordedAt).toBeTypeOf("number");
      }),
      layer,
    );
  });

  it("getRecentOutcomes excludes snapshots without outcomes", () => {
    const layer = makeLayer();

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveSignalSnapshot(makeSnapshot({ timestamp: 1_000_000 }));
        yield* db.saveSignalSnapshot(makeSnapshot({ timestamp: 2_000_000 }));
        const outcomes = yield* db.getRecentOutcomes(10);
        expect(outcomes).toHaveLength(0);
      }),
      layer,
    );
  });

  it("getRecentOutcomes respects the limit parameter", () => {
    const layer = makeLayer();

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const id1 = yield* db.saveSignalSnapshot(makeSnapshot({ timestamp: 1_000_000 }));
        const id2 = yield* db.saveSignalSnapshot(makeSnapshot({ timestamp: 2_000_000 }));
        const id3 = yield* db.saveSignalSnapshot(makeSnapshot({ timestamp: 3_000_000 }));
        yield* db.recordSignalOutcome(id1, 10);
        yield* db.recordSignalOutcome(id2, 20);
        yield* db.recordSignalOutcome(id3, 30);
        const outcomes = yield* db.getRecentOutcomes(2);
        expect(outcomes).toHaveLength(2);
        // ordered by outcome_recorded_at DESC — most recent first
        expect(outcomes[0]!.outcomePnlUsd).toBe(30);
        expect(outcomes[1]!.outcomePnlUsd).toBe(20);
      }),
      layer,
    );
  });

  it("records outcome only on the targeted snapshot when timestamps collide", () => {
    const layer = makeLayer();
    const timestamp = 1_000_000;

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const idA = yield* db.saveSignalSnapshot(makeSnapshot({ timestamp, feeIlRatio: 1.5 }));
        yield* db.saveSignalSnapshot(makeSnapshot({ timestamp, feeIlRatio: 2.0 }));
        yield* db.recordSignalOutcome(idA, 100);
        const all = yield* db.getSignalSnapshots(
          "Pool111111111111111111111111111111111111111",
          0,
          2_000_000,
        );
        expect(all).toHaveLength(2);
        const a = all.find((s) => s.feeIlRatio === 1.5);
        const b = all.find((s) => s.feeIlRatio === 2.0);
        expect(a).toBeDefined();
        expect(b).toBeDefined();
        expect(a!.outcomePnlUsd).toBe(100);
        expect(b!.outcomePnlUsd).toBeNull();
      }),
      layer,
    );
  });

  // ─── getEvolvedThresholds + saveEvolvedThresholds ────────────────────────

  it("returns null when no evolved thresholds are saved", () => {
    const layer = makeLayer();

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const result = yield* db.getEvolvedThresholds();
        expect(result).toBeNull();
      }),
      layer,
    );
  });

  it("saves and retrieves evolved thresholds round-trip", () => {
    const layer = makeLayer();
    const thresholds = {
      minFeeIlRatio: 1.5,
      volumeAuthThreshold: 0.8,
      minBinUtilization: 0.4,
    };

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveEvolvedThresholds(thresholds);
        const result = yield* db.getEvolvedThresholds();
        expect(result).not.toBeNull();
        expect(result!.minFeeIlRatio).toBe(1.5);
        expect(result!.volumeAuthThreshold).toBe(0.8);
        expect(result!.minBinUtilization).toBe(0.4);
      }),
      layer,
    );
  });

  it("overwrites evolved thresholds on subsequent saves", () => {
    const layer = makeLayer();

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveEvolvedThresholds({
          minFeeIlRatio: 1.0,
          volumeAuthThreshold: 0.5,
          minBinUtilization: 0.2,
        });
        yield* db.saveEvolvedThresholds({
          minFeeIlRatio: 2.0,
          volumeAuthThreshold: 0.9,
          minBinUtilization: 0.6,
        });
        const result = yield* db.getEvolvedThresholds();
        expect(result!.minFeeIlRatio).toBe(2.0);
        expect(result!.volumeAuthThreshold).toBe(0.9);
        expect(result!.minBinUtilization).toBe(0.6);
      }),
      layer,
    );
  });

  // ─── getClosedPositionOutcomes ───────────────────────────────────────────

  it("returns only ENTER and HOLD actions with recorded outcomes", () => {
    const layer = makeLayer();

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const base = {
          poolAddress: "Pool111111111111111111111111111111111111111",
          feeIlRatio: 1.5,
          volumeAuthenticity: 0.8,
          binUtilization: 0.6,
          tvlUsd: 100_000,
          tvlVelocity: 0,
          volatilityStddev: 2,
          binStep: 10,
          confidence: 0.7,
        };

        const id1 = yield* db.saveSignalSnapshot({ ...base, timestamp: 1, action: "ENTER" });
        const id2 = yield* db.saveSignalSnapshot({ ...base, timestamp: 2, action: "HOLD" });
        const id3 = yield* db.saveSignalSnapshot({ ...base, timestamp: 3, action: "REBALANCE" });
        const id4 = yield* db.saveSignalSnapshot({ ...base, timestamp: 4, action: "EXIT" });

        yield* db.recordSignalOutcome(id1, 50);
        yield* db.recordSignalOutcome(id2, 30);
        yield* db.recordSignalOutcome(id3, -10);
        yield* db.recordSignalOutcome(id4, -20);

        const outcomes = yield* db.getClosedPositionOutcomes(10);
        expect(outcomes).toHaveLength(2);
        expect(outcomes[0]!.pnlUsd).toBe(30);
        expect(outcomes[1]!.pnlUsd).toBe(50);
      }),
      layer,
    );
  });

  // ─── provenance-gated evolution training (v34 known-flags) ───────────────

  it("excludes unknown-provenance rows from signal lift per-signal, flagged rows included", () => {
    const layer = makeLayer();

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const flagged = { feeIlKnown: true, volumeAuthKnown: true, binUtilKnown: true };
        const unknown = { feeIlKnown: false, volumeAuthKnown: false, binUtilKnown: false };
        // Flagged (measured) rows: winners high, losers low on every signal.
        const measured: Array<Partial<SignalSnapshot> & { pnl: number }> = [
          { feeIlRatio: 3.0, volumeAuthenticity: 0.9, binUtilization: 0.7, pnl: 10 },
          { feeIlRatio: 2.0, volumeAuthenticity: 0.8, binUtilization: 0.6, pnl: 10 },
          { feeIlRatio: 1.0, volumeAuthenticity: 0.3, binUtilization: 0.2, pnl: -10 },
          { feeIlRatio: 0.5, volumeAuthenticity: 0.4, binUtilization: 0.3, pnl: -10 },
        ];
        // Heuristic-provenance rows with the OPPOSITE pattern: including them
        // would flip the fee lift negative. The first also OMITS the flags
        // entirely — absent provenance must store as unknown (0).
        const heuristic: Array<{ snap: Partial<SignalSnapshot> & { pnl: number } }> = [
          { snap: { feeIlRatio: 0.1, volumeAuthenticity: 0.1, binUtilization: 0.1, pnl: 10 } },
          {
            snap: {
              ...unknown,
              feeIlRatio: 0.2,
              volumeAuthenticity: 0.15,
              binUtilization: 0.15,
              pnl: 10,
            },
          },
          {
            snap: {
              ...unknown,
              feeIlRatio: 5.0,
              volumeAuthenticity: 0.95,
              binUtilization: 0.9,
              pnl: -10,
            },
          },
          {
            snap: {
              ...unknown,
              feeIlRatio: 4.0,
              volumeAuthenticity: 0.9,
              binUtilization: 0.85,
              pnl: -10,
            },
          },
        ];

        let ts = 1_000_000;
        for (const { pnl, ...row } of measured) {
          const id = yield* db.saveSignalSnapshot(
            makeSnapshot({ ...flagged, ...row, timestamp: ts++, action: "ENTER" }),
          );
          yield* db.recordSignalOutcome(id, pnl);
        }
        for (const { snap } of heuristic) {
          const { pnl, ...rest } = snap;
          const id = yield* db.saveSignalSnapshot(
            makeSnapshot({ ...rest, timestamp: ts++, action: "ENTER" }),
          );
          yield* db.recordSignalOutcome(id, pnl);
        }

        const outcomes = yield* db.getClosedPositionOutcomes(100);
        // Flags ride along explicitly; filtering is the consumer's per-signal job.
        expect(outcomes).toHaveLength(8);
        expect(outcomes.filter((o) => o.feeIlKnown === true)).toHaveLength(4);
        expect(outcomes.filter((o) => o.feeIlKnown === false)).toHaveLength(4);

        // Fee lift from measured rows only: winMean 2.5, loseMean 0.75 → 0.7.
        // (Including the heuristic rows would make it negative.)
        expect(computeSignalLift(outcomes, "feeIlRatio")).toBeCloseTo(0.7, 10);
        // Volume lift likewise measured-only: (0.85 − 0.35) / 0.85.
        expect(computeSignalLift(outcomes, "volumeAuthenticity")).toBeCloseTo(0.5 / 0.85, 10);

        // Gecko-style row: MODELED fee (unknown) but REAL volume/bin. It must
        // not move the fee lift, and must move the volume lift (winner with
        // low volume authenticity: winMean (0.9+0.8+0.05)/3 → lift 0.4).
        const geckoId = yield* db.saveSignalSnapshot(
          makeSnapshot({
            feeIlKnown: false,
            volumeAuthKnown: true,
            binUtilKnown: true,
            feeIlRatio: 20,
            volumeAuthenticity: 0.05,
            binUtilization: 0.9,
            timestamp: ts++,
            action: "ENTER",
          }),
        );
        yield* db.recordSignalOutcome(geckoId, 10);
        const withGecko = yield* db.getClosedPositionOutcomes(100);
        expect(computeSignalLift(withGecko, "feeIlRatio")).toBeCloseTo(0.7, 10);
        expect(computeSignalLift(withGecko, "volumeAuthenticity")).toBeCloseTo(0.4, 10);
      }),
      layer,
    );
  });

  it("first outcome write wins — shared-snapshot ladder legs cannot overwrite", () => {
    const layer = makeLayer();

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const id = yield* db.saveSignalSnapshot(makeSnapshot({ timestamp: 1_000_000 }));
        yield* db.recordSignalOutcome(id, 10);
        // Second leg of a paper ladder closing on the SAME snapshot id.
        yield* db.recordSignalOutcome(id, -99);
        const snapshots = yield* db.getSignalSnapshots(
          "Pool111111111111111111111111111111111111111",
          0,
          2_000_000,
        );
        expect(snapshots[0]!.outcomePnlUsd).toBe(10);
        const outcomes = yield* db.getClosedPositionOutcomes(10);
        expect(outcomes).toHaveLength(1);
        expect(outcomes[0]!.pnlUsd).toBe(10);
      }),
      layer,
    );
  });

  it("migration v34 defaults legacy snapshot known-flags to 0 and is idempotent", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-signal-v34-"));
    const dbPath = join(dir, "prism.db");
    try {
      const old = new Database(dbPath);
      old.exec(`
        CREATE TABLE _migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL);
        INSERT INTO _migrations VALUES (33, 'sol_denominated_realized_pnl', 1);
        CREATE TABLE signal_snapshots (
          id INTEGER PRIMARY KEY AUTOINCREMENT, pool_address TEXT NOT NULL, timestamp INTEGER NOT NULL,
          fee_il_ratio REAL NOT NULL, volume_authenticity REAL NOT NULL, bin_utilization REAL NOT NULL,
          tvl_usd REAL NOT NULL, tvl_velocity REAL NOT NULL, volatility_stddev REAL NOT NULL,
          bin_step INTEGER NOT NULL, action TEXT NOT NULL, confidence REAL NOT NULL,
          outcome_pnl_usd REAL, outcome_recorded_at INTEGER, position_mode TEXT
        );
        INSERT INTO signal_snapshots (pool_address, timestamp, fee_il_ratio, volume_authenticity, bin_utilization, tvl_usd, tvl_velocity, volatility_stddev, bin_step, action, confidence)
        VALUES ('pool1', 1, 2.0, 0.8, 0.6, 100000, 0, 2, 10, 'ENTER', 0.7);
      `);
      old.close();

      const db = createDatabase(dbPath);
      // SAFETY: PRAGMA table_info returns one row per column with a name field.
      const columns = db.query("PRAGMA table_info(signal_snapshots)").all() as Array<{
        name: string;
      }>;
      expect(columns.map((c) => c.name)).toEqual(
        expect.arrayContaining(["fee_il_known", "volume_auth_known", "bin_util_known"]),
      );
      // SAFETY: fixed SELECT over the seeded single row returns its flag columns.
      const legacy = db
        .query(
          "SELECT fee_il_known, volume_auth_known, bin_util_known FROM signal_snapshots WHERE pool_address = 'pool1'",
        )
        .get() as { fee_il_known: number; volume_auth_known: number; bin_util_known: number };
      expect(legacy).toEqual({ fee_il_known: 0, volume_auth_known: 0, bin_util_known: 0 });
      expect(db.query("SELECT MAX(version) AS version FROM _migrations").get()).toEqual({
        version: MAX_SUPPORTED_DB_MIGRATION_VERSION,
      });
      db.close();

      const reopened = createDatabase(dbPath);
      expect(reopened.query("SELECT MAX(version) AS version FROM _migrations").get()).toEqual({
        version: MAX_SUPPORTED_DB_MIGRATION_VERSION,
      });
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // ─── signal weights DB round-trip ────────────────────────────────────────

  it("returns null when no signal weights are saved", () => {
    const layer = makeLayer();

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const result = yield* db.getSignalWeights();
        expect(result).toBeNull();
      }),
      layer,
    );
  });

  it("saves and retrieves signal weights round-trip", () => {
    const layer = makeLayer();
    const weights = {
      feeIlRatio: 1.2,
      volumeAuthenticity: 0.9,
      binUtilization: 1.1,
      tvlUsd: 1.0,
      tvlVelocity: 1.0,
      updatedAt: Date.now(),
    };

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveSignalWeights(weights);
        const result = yield* db.getSignalWeights();
        expect(result).not.toBeNull();
        expect(result!.feeIlRatio).toBe(1.2);
        expect(result!.volumeAuthenticity).toBe(0.9);
        expect(result!.binUtilization).toBe(1.1);
        expect(result!.tvlUsd).toBe(1.0);
        expect(result!.tvlVelocity).toBe(1.0);
      }),
      layer,
    );
  });
});
