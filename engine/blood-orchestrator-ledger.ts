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
    const heartbeat = db
      .query<HeartbeatRow, [string]>(HEARTBEAT_SQL)
      .get(CYCLE_HEALTH_METADATA_KEY);
    return {
      schema_version: version.user_version,
      active_positions: counts.active_positions,
      pending_close_positions: counts.pending_close_positions,
      closed_positions: counts.closed_positions,
      realized_pnl_usd_micro: counts.realized_pnl_usd_micro,
      last_heartbeat_at_ms: heartbeatTimestampMs(heartbeat?.value ?? null),
    };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

function heartbeatTimestampMs(raw: string | null): number | null {
  const health = parseCycleHealth(raw);
  if (health === null || !Number.isFinite(health.timestamp)) return null;
  return Math.trunc(health.timestamp);
}

/** Canonical field-by-field comparison used by the shadow glue and parity. */
export function orchestratorLedgerInputsEqual(
  left: BloodOrchestratorLedgerInputs | null,
  right: BloodOrchestratorLedgerInputs | null,
): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.schema_version === right.schema_version &&
    left.active_positions === right.active_positions &&
    left.pending_close_positions === right.pending_close_positions &&
    left.closed_positions === right.closed_positions &&
    left.realized_pnl_usd_micro === right.realized_pnl_usd_micro &&
    left.last_heartbeat_at_ms === right.last_heartbeat_at_ms
  );
}
