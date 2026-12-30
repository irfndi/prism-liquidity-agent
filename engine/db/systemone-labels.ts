import type { Database } from "bun:sqlite";
import {
  deriveObservedEventLabels,
  SYSTEMONE_OBSERVED_LABELS_SOURCE,
  type SystemOneObservedEventLabels,
  type SystemOneSnapshotPoint,
} from "../systemone-calibration.js";
import { registerPositionCloseHook } from "./close-hooks.js";
import { queryAll, queryOne, runOne } from "./context.js";

interface PositionWindowRow {
  readonly pool_address: string;
  readonly timestamp: number;
  readonly closed_at: number | null;
  readonly paper_exited_at: number | null;
}

interface SnapshotLabelRow {
  readonly timestamp: number;
  readonly tvl_usd: number | null;
  readonly volume_24h_usd: number | null;
  readonly fees_24h_usd: number | null;
  readonly stats_source: string | null;
}

function boolToColumn(value: boolean | null): number | null {
  return value === null ? null : value ? 1 : 0;
}

/**
 * Stamp observed-event labels onto every System One verdict linked to a
 * position, derived from the pool's snapshots over [openedAt, closedAt].
 * Idempotent (first stamp wins — settlement actualization may re-finalize a
 * close long after the labels were derived) and fail-open: any read/write
 * problem returns null labels WITHOUT throwing, so a label failure can never
 * fail the close it annotates. Returns the derived labels when the position
 * exists, null when it does not.
 */
function stampSystemOneObservedLabelsForPosition(
  db: Database,
  positionId: string,
  closedAtMs: number = Date.now(),
): SystemOneObservedEventLabels | null {
  try {
    const position = queryOne<PositionWindowRow>(
      db,
      `SELECT pool_address, timestamp, closed_at, paper_exited_at
       FROM positions WHERE position_id = ?`,
      positionId,
    );
    if (position === null) return null;
    const openedAt = Number(position.timestamp);
    const isClosedAt = position.closed_at !== null || position.paper_exited_at !== null;
    if (!isClosedAt) return null;
    const closedAt =
      position.closed_at !== null ? Number(position.closed_at) : Number(position.paper_exited_at);
    if (!Number.isFinite(closedAt) || closedAt < openedAt) return null;
    const rows = queryAll<SnapshotLabelRow>(
      db,
      `SELECT timestamp, tvl_usd, volume_24h_usd, fees_24h_usd, stats_source
       FROM pool_snapshots
       WHERE pool_address = ? AND timestamp >= ? AND timestamp <= ?
       ORDER BY timestamp ASC`,
      String(position.pool_address),
      openedAt,
      closedAt,
    );
    const snapshots: SystemOneSnapshotPoint[] = rows.map((row) => ({
      timestamp: Number(row.timestamp),
      tvlUsd: row.tvl_usd === null ? null : Number(row.tvl_usd),
      volume24hUsd: row.volume_24h_usd === null ? null : Number(row.volume_24h_usd),
      fees24hUsd: row.fees_24h_usd === null ? null : Number(row.fees_24h_usd),
      statsSource: row.stats_source === null ? null : String(row.stats_source),
    }));
    const labels = deriveObservedEventLabels({ openedAt, closedAt, snapshots });
    runOne(
      db,
      `UPDATE systemone_verdicts
       SET observed_drain_risk = ?, observed_wash_manipulation = ?,
           observed_spike_exhaustion = ?, observed_labels_at = ?,
           observed_labels_source = ?
       WHERE position_id = ? AND observed_labels_at IS NULL`,
      boolToColumn(labels.drainRisk),
      boolToColumn(labels.washManipulation),
      boolToColumn(labels.spikeExhaustion),
      Number.isFinite(closedAtMs) ? closedAtMs : closedAt,
      SYSTEMONE_OBSERVED_LABELS_SOURCE,
      positionId,
    );
    return labels;
  } catch {
    return null;
  }
}

/** Register the System One observed-label stamping as a position-close hook.
 *  Called by the advisory plugin host when it loads (idempotent). */
export function registerSystemOneObservedLabelsHook(): void {
  registerPositionCloseHook((db, positionId, closedAtMs) => {
    stampSystemOneObservedLabelsForPosition(db, positionId, closedAtMs ?? Date.now());
  });
}
