import { Effect } from "effect";
import type { Database } from "bun:sqlite";
import type { SignalSnapshot, SignalWeights } from "../types.js";
import { DbRow, queryAll, queryOne, runOne, tryDb } from "./context.js";

// Structural twins of the evolution types owned by engine/strategy-service.ts:
// importing that module would pull this store into the services/config SCC.
interface EvolvableThresholds {
  readonly minFeeIlRatio: number;
  readonly volumeAuthThreshold: number;
  readonly minBinUtilization: number;
}

interface LaneOutcomeRecord {
  readonly feeIlRatio: number;
  readonly volumeAuthenticity: number;
  readonly binUtilization: number;
  readonly pnlUsd: number;
  readonly outcomeRecordedAt: number;
  readonly feeIlKnown?: boolean | undefined;
  readonly volumeAuthKnown?: boolean | undefined;
  readonly binUtilKnown?: boolean | undefined;
  readonly positionMode?: string | null | undefined;
}

interface SignalStore {
  readonly saveSignalSnapshot: (snapshot: SignalSnapshot) => Effect.Effect<number, Error>;
  readonly getSignalSnapshots: (
    poolAddress: string,
    startMs: number,
    endMs: number,
  ) => Effect.Effect<
    ReadonlyArray<
      SignalSnapshot & { outcomePnlUsd: number | null; outcomeRecordedAt: number | null }
    >,
    Error
  >;
  readonly recordSignalOutcome: (snapshotId: number, pnlUsd: number) => Effect.Effect<void, Error>;
  readonly getRecentOutcomes: (limit: number) => Effect.Effect<
    ReadonlyArray<{
      poolAddress: string;
      timestamp: number;
      feeIlRatio: number;
      volumeAuthenticity: number;
      binUtilization: number;
      tvlUsd: number;
      tvlVelocity: number;
      volatilityStddev: number;
      binStep: number;
      action: string;
      confidence: number;
      outcomePnlUsd: number | null;
      outcomeRecordedAt: number | null;
    }>,
    Error
  >;
  readonly getEvolvedThresholds: () => Effect.Effect<EvolvableThresholds | null, Error>;
  readonly saveEvolvedThresholds: (thresholds: EvolvableThresholds) => Effect.Effect<void, Error>;
  readonly getClosedPositionOutcomes: (
    limit: number,
  ) => Effect.Effect<ReadonlyArray<LaneOutcomeRecord>, Error>;
  readonly getSignalWeights: () => Effect.Effect<SignalWeights | null, Error>;
  readonly saveSignalWeights: (weights: SignalWeights) => Effect.Effect<void, Error>;
}

export function createSignalStore(db: Database): SignalStore {
  return {
    saveSignalSnapshot: (snapshot) =>
      tryDb(() => {
        const result =
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          (db.run as (sql: string, ...params: unknown[]) => { lastInsertRowid: number | bigint })(
            `INSERT INTO signal_snapshots (pool_address, timestamp, fee_il_ratio, volume_authenticity, bin_utilization, tvl_usd, tvl_velocity, volatility_stddev, bin_step, action, confidence, position_mode, fee_il_known, volume_auth_known, bin_util_known) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            snapshot.poolAddress,
            snapshot.timestamp,
            snapshot.feeIlRatio,
            snapshot.volumeAuthenticity,
            snapshot.binUtilization,
            snapshot.tvlUsd,
            snapshot.tvlVelocity,
            snapshot.volatilityStddev,
            snapshot.binStep,
            snapshot.action,
            snapshot.confidence,
            snapshot.positionMode ?? null,
            // SAFETY: only an explicit true is measured — absent flags are
            // unknown provenance (stored 0), excluded from evolution.
            snapshot.feeIlKnown === true ? 1 : 0,
            snapshot.volumeAuthKnown === true ? 1 : 0,
            snapshot.binUtilKnown === true ? 1 : 0,
          );
        return Number(result.lastInsertRowid);
      }),

    getSignalSnapshots: (poolAddress, startMs, endMs) =>
      tryDb(() => {
        const rows = queryAll<DbRow>(
          db,
          `SELECT pool_address as poolAddress, timestamp, fee_il_ratio as feeIlRatio,
                volume_authenticity as volumeAuthenticity, bin_utilization as binUtilization,
                tvl_usd as tvlUsd, tvl_velocity as tvlVelocity,
                volatility_stddev as volatilityStddev, bin_step as binStep,
                action, confidence, outcome_pnl_usd as outcomePnlUsd,
                outcome_recorded_at as outcomeRecordedAt,
                fee_il_known as feeIlKnown, volume_auth_known as volumeAuthKnown,
                bin_util_known as binUtilKnown
              FROM signal_snapshots
              WHERE pool_address = ? AND timestamp BETWEEN ? AND ?
              ORDER BY timestamp ASC`,
          poolAddress,
          startMs,
          endMs,
        );
        return rows.map((r) => ({
          poolAddress: String(r.poolAddress),
          timestamp: Number(r.timestamp),
          feeIlRatio: Number(r.feeIlRatio),
          volumeAuthenticity: Number(r.volumeAuthenticity),
          binUtilization: Number(r.binUtilization),
          tvlUsd: Number(r.tvlUsd),
          tvlVelocity: Number(r.tvlVelocity),
          volatilityStddev: Number(r.volatilityStddev),
          binStep: Number(r.binStep),
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          action: String(r.action) as SignalSnapshot["action"],
          confidence: Number(r.confidence),
          outcomePnlUsd: r.outcomePnlUsd != null ? Number(r.outcomePnlUsd) : null,
          outcomeRecordedAt: r.outcomeRecordedAt != null ? Number(r.outcomeRecordedAt) : null,
          // SAFETY: SQLite integers round-trip as numbers; only 1 is known.
          feeIlKnown: Number(r.feeIlKnown) === 1,
          volumeAuthKnown: Number(r.volumeAuthKnown) === 1,
          binUtilKnown: Number(r.binUtilKnown) === 1,
        }));
      }),

    recordSignalOutcome: (snapshotId, pnlUsd) =>
      tryDb(() => {
        // First-writer wins: paper ladder legs share ONE signal snapshot
        // (one split unit, one entry decision), so their closes must not
        // overwrite each other's outcome label — the first closed leg
        // labels the shared snapshot and later legs no-op. Same guard
        // stops a settlement finalization re-booking the same snapshot.
        runOne(
          db,
          `UPDATE signal_snapshots SET outcome_pnl_usd = ?, outcome_recorded_at = ? WHERE id = ? AND outcome_pnl_usd IS NULL`,
          pnlUsd,
          Date.now(),
          snapshotId,
        );
      }),

    getRecentOutcomes: (limit) =>
      tryDb(() => {
        const rows = queryAll<DbRow>(
          db,
          `SELECT pool_address as poolAddress, timestamp, fee_il_ratio as feeIlRatio,
                volume_authenticity as volumeAuthenticity, bin_utilization as binUtilization,
                tvl_usd as tvlUsd, tvl_velocity as tvlVelocity,
                volatility_stddev as volatilityStddev, bin_step as binStep,
                action, confidence, outcome_pnl_usd as outcomePnlUsd,
                outcome_recorded_at as outcomeRecordedAt
              FROM signal_snapshots
              WHERE outcome_pnl_usd IS NOT NULL
              ORDER BY outcome_recorded_at DESC LIMIT ?`,
          limit,
        );
        return rows.map((r) => ({
          poolAddress: String(r.poolAddress),
          timestamp: Number(r.timestamp),
          feeIlRatio: Number(r.feeIlRatio),
          volumeAuthenticity: Number(r.volumeAuthenticity),
          binUtilization: Number(r.binUtilization),
          tvlUsd: Number(r.tvlUsd),
          tvlVelocity: Number(r.tvlVelocity),
          volatilityStddev: Number(r.volatilityStddev),
          binStep: Number(r.binStep),
          action: String(r.action),
          confidence: Number(r.confidence),
          outcomePnlUsd: r.outcomePnlUsd != null ? Number(r.outcomePnlUsd) : null,
          outcomeRecordedAt: r.outcomeRecordedAt != null ? Number(r.outcomeRecordedAt) : null,
        }));
      }),

    getEvolvedThresholds: () =>
      tryDb(() => {
        const feeRow = queryOne<{ value: string }>(
          db,
          "SELECT value FROM metadata WHERE key = ?",
          "evolved_min_fee_il_ratio",
        );
        const authRow = queryOne<{ value: string }>(
          db,
          "SELECT value FROM metadata WHERE key = ?",
          "evolved_volume_auth_threshold",
        );
        const utilRow = queryOne<{ value: string }>(
          db,
          "SELECT value FROM metadata WHERE key = ?",
          "evolved_min_bin_utilization",
        );
        if (!feeRow || !authRow || !utilRow) return null;
        return {
          minFeeIlRatio: Number(feeRow.value),
          volumeAuthThreshold: Number(authRow.value),
          minBinUtilization: Number(utilRow.value),
        };
      }),

    saveEvolvedThresholds: (thresholds) =>
      tryDb(() => {
        runOne(
          db,
          "INSERT OR REPLACE INTO metadata (key, value, updated_at) VALUES (?, ?, ?)",
          "evolved_min_fee_il_ratio",
          String(thresholds.minFeeIlRatio),
          Date.now(),
        );
        runOne(
          db,
          "INSERT OR REPLACE INTO metadata (key, value, updated_at) VALUES (?, ?, ?)",
          "evolved_volume_auth_threshold",
          String(thresholds.volumeAuthThreshold),
          Date.now(),
        );
        runOne(
          db,
          "INSERT OR REPLACE INTO metadata (key, value, updated_at) VALUES (?, ?, ?)",
          "evolved_min_bin_utilization",
          String(thresholds.minBinUtilization),
          Date.now(),
        );
      }),

    getClosedPositionOutcomes: (limit) =>
      tryDb(() => {
        const rows = queryAll<DbRow>(
          db,
          `SELECT fee_il_ratio as feeIlRatio,
                volume_authenticity as volumeAuthenticity,
                bin_utilization as binUtilization,
                outcome_pnl_usd as pnlUsd,
                outcome_recorded_at as outcomeRecordedAt,
                position_mode as positionMode,
                fee_il_known as feeIlKnown, volume_auth_known as volumeAuthKnown,
                bin_util_known as binUtilKnown
              FROM signal_snapshots
              WHERE outcome_recorded_at IS NOT NULL
                AND outcome_pnl_usd IS NOT NULL
                AND (action = 'ENTER' OR action = 'HOLD')
              ORDER BY outcome_recorded_at DESC
              LIMIT ?`,
          limit,
        );
        // Known-flags ride along explicitly (v34; legacy rows are 0): the
        // pure evolution consumers filter PER-SIGNAL on them, so a gecko
        // row (fee modeled, volume real) still trains the volume/bin legs
        // but never the fee leg.
        return rows.map((r) => ({
          feeIlRatio: Number(r.feeIlRatio),
          volumeAuthenticity: Number(r.volumeAuthenticity),
          binUtilization: Number(r.binUtilization),
          pnlUsd: Number(r.pnlUsd),
          outcomeRecordedAt: Number(r.outcomeRecordedAt),
          positionMode: r.positionMode != null ? String(r.positionMode) : null,
          // SAFETY: SQLite integers round-trip as numbers; only 1 is known.
          feeIlKnown: Number(r.feeIlKnown) === 1,
          volumeAuthKnown: Number(r.volumeAuthKnown) === 1,
          binUtilKnown: Number(r.binUtilKnown) === 1,
        }));
      }),

    getSignalWeights: () =>
      tryDb(() => {
        const row = queryOne<{ value: string }>(
          db,
          "SELECT value FROM metadata WHERE key = ?",
          "signal_weights",
        );
        if (!row) return null;
        try {
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          return JSON.parse(row.value) as SignalWeights;
        } catch {
          return null;
        }
      }),

    saveSignalWeights: (weights) =>
      tryDb(() => {
        runOne(
          db,
          "INSERT OR REPLACE INTO metadata (key, value, updated_at) VALUES (?, ?, ?)",
          "signal_weights",
          JSON.stringify(weights),
          Date.now(),
        );
      }),
  };
}
