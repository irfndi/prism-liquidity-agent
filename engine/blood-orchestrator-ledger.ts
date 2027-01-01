/**
 * Read-only TypeScript oracle for the Blood orchestrator's ledger input path
 * (orchestrator-v1 slice S3).
 *
 * Mirrors `native/blood/orchestrator_ledger.blood` over the same SQL: the
 * active / pending-close / closed position counts, the closed realized USD
 * total in integer micro-dollars, the ledger schema version and the
 * `cycle_health` heartbeat timestamp. The shadow glue compares Blood's
 * `tick_decisions.decisions.ledgerInputs` against this read and
 * `scripts/blood/parity-orchestrator.ts` diffs it for the parity fixture.
 *
 * This opens the ledger with `{ readonly: true }` — the ledger writer and the
 * single-writer duty stay in TypeScript; nothing here writes, migrates or
 * holds a lock. A missing file, missing table or malformed row returns null
 * (fail open, the TypeScript inputs stay authoritative).
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import type { BloodOrchestratorLedgerInputs } from "./blood-orchestrator-protocol.js";
import { CYCLE_HEALTH_METADATA_KEY, parseCycleHealth } from "./cycle-health.js";

const COUNTS_SQL = `SELECT
  (SELECT COUNT(*) FROM positions WHERE paper_exited_at IS NULL AND closed_at IS NULL AND close_pending_verification_at IS NULL) AS active_positions,
  (SELECT COUNT(*) FROM positions WHERE close_pending_verification_at IS NOT NULL AND closed_at IS NULL AND paper_exited_at IS NULL) AS pending_close_positions,
  (SELECT COUNT(*) FROM positions WHERE COALESCE(closed_at, paper_exited_at) IS NOT NULL) AS closed_positions,
  CAST(ROUND(COALESCE((SELECT SUM(realized_pnl_usd) FROM positions WHERE COALESCE(closed_at, paper_exited_at) IS NOT NULL AND realized_pnl_usd IS NOT NULL AND realized_pnl_usd > -1e308 AND realized_pnl_usd < 1e308), 0) * 1000000, 0) AS INTEGER) AS realized_pnl_usd_micro`;

const HEARTBEAT_SQL = "SELECT CAST(value AS TEXT) AS value FROM metadata WHERE key = ?";

interface CountsRow {
  readonly active_positions: number;
  readonly pending_close_positions: number;
  readonly closed_positions: number;
  readonly realized_pnl_usd_micro: number;
}

interface VersionRow {
  readonly user_version: number;
}

interface HeartbeatRow {
  readonly value: string | null;
}

/** Ledger-derived tick inputs, or null when the ledger cannot be read. */
export function readOrchestratorLedgerInputs(dbPath: string): BloodOrchestratorLedgerInputs | null {
  if (!existsSync(dbPath)) return null;
  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    const version = db.query<VersionRow, []>("PRAGMA user_version").get();
    const counts = db.query<CountsRow, []>(COUNTS_SQL).get();
    if (version === null || counts === null) return null;
    // Mirrors the Blood safe-integer bound: a drifted total the wire cannot
    // carry exactly makes the whole document unavailable on both sides.
    if (!Number.isSafeInteger(counts.realized_pnl_usd_micro)) return null;
    const heartbeat = db
      .query<HeartbeatRow, [string]>(HEARTBEAT_SQL)
      .get(CYCLE_HEALTH_METADATA_KEY);
    return {
      schemaVersion: version.user_version,
      activePositions: counts.active_positions,
      pendingClosePositions: counts.pending_close_positions,
      closedPositions: counts.closed_positions,
      realizedPnlUsdMicro: counts.realized_pnl_usd_micro,
      lastHeartbeatAtMs: heartbeatTimestampMs(heartbeat?.value ?? null),
    };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

const HEARTBEAT_TIMESTAMP_MAX_MS = 1e15;

// Mirrors the Blood `HEARTBEAT_SQL` predicate: a valid cycle_health record
// (numeric timestamp / budgetSkipped / rpc429s) with a millisecond timestamp in
// [0, 1e15); everything else is null on both sides.
function heartbeatTimestampMs(raw: string | null): number | null {
  const health = parseCycleHealth(raw);
  if (health === null) return null;
  const timestamp = health.timestamp;
  if (!Number.isFinite(timestamp) || timestamp < 0 || timestamp >= HEARTBEAT_TIMESTAMP_MAX_MS) {
    return null;
  }
  return Math.trunc(timestamp);
}

/** Canonical field-by-field comparison used by the shadow glue and parity. */
export function orchestratorLedgerInputsEqual(
  left: BloodOrchestratorLedgerInputs | null,
  right: BloodOrchestratorLedgerInputs | null,
): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.schemaVersion === right.schemaVersion &&
    left.activePositions === right.activePositions &&
    left.pendingClosePositions === right.pendingClosePositions &&
    left.closedPositions === right.closedPositions &&
    left.realizedPnlUsdMicro === right.realizedPnlUsdMicro &&
    left.lastHeartbeatAtMs === right.lastHeartbeatAtMs
  );
}
