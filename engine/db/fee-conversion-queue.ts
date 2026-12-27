import type { Database } from "bun:sqlite";
import { randomUUID } from "crypto";
import * as Effect from "effect/Effect";
import { isUsableProbeChunk, settlementProbeChunk } from "../autonomous/settlement-execution.js";
import type {
  FeeConversionPendingAttemptOutcome,
  FeeConversionPendingRecord,
  FeeConversionPendingStatus,
} from "../contracts/db-fee-conversion.js";
import { queryAll, queryOne, runOne, tryDb } from "./context.js";

/** Bounded retry budget before a stranded fee leg is terminalized. */
const FEE_CONVERSION_DEFAULT_MAX_ATTEMPTS = 6;
/** Exponential backoff base (first retry waits 1 minute). */
const FEE_CONVERSION_RETRY_BASE_MS = 60_000;
/** Backoff ceiling (1 hour). */
const FEE_CONVERSION_RETRY_MAX_MS = 3_600_000;
/** Default due-row drain batch size per claim pass. */
const FEE_CONVERSION_DEFAULT_DUE_LIMIT = 25;
/**
 * Dyadic chunk divisors tried after the full-size quote breaches Jupiter's
 * impact cap: 50%, then 25% (reusing the settlement probe's dyadic chunk
 * helpers so the two impact-bound paths share one chunking contract).
 */
const FEE_CONVERSION_PROBE_DIVISORS = [2, 4] as const;

interface FeeConversionPendingRow {
  readonly id: string;
  readonly position_id: string;
  readonly pool_address: string;
  readonly mint: string;
  readonly amount_atomic: string;
  readonly estimated_usd: number | null;
  readonly attempts: number;
  readonly max_attempts: number;
  readonly last_error: string | null;
  readonly status: string;
  readonly created_at: number;
  readonly updated_at: number;
  readonly next_retry_at: number;
  readonly tx_signature: string | null;
  readonly inflight_amount_atomic: string | null;
  readonly claim_owner: string | null;
  readonly claim_expires_at: number | null;
}

function parseStatus(value: string): FeeConversionPendingStatus {
  if (value === "partial" || value === "converted" || value === "terminal") return value;
  return "pending";
}

function rowToRecord(row: FeeConversionPendingRow): FeeConversionPendingRecord {
  return {
    id: row.id,
    positionId: row.position_id,
    poolAddress: row.pool_address,
    mint: row.mint,
    amountAtomic: row.amount_atomic,
    estimatedUsd: row.estimated_usd,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    lastError: row.last_error,
    status: parseStatus(row.status),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    nextRetryAt: Number(row.next_retry_at),
    txSignature: row.tx_signature ?? null,
    inflightAmountAtomic: row.inflight_amount_atomic ?? null,
  };
}

/** Exponential retry delay for the attempt count (0 = first retry). */
function feeConversionRetryDelayMs(attempts: number): number {
  const exponent = Math.max(0, Math.min(20, Math.floor(attempts)));
  const delay = FEE_CONVERSION_RETRY_BASE_MS * 2 ** exponent;
  return Number.isFinite(delay)
    ? Math.min(FEE_CONVERSION_RETRY_MAX_MS, delay)
    : FEE_CONVERSION_RETRY_MAX_MS;
}

/**
 * Candidate sell sizes for one due row: the full remainder first, then the
 * dyadic prefixes (50%, 25%) only when a previous size breached the impact
 * cap. Empty for non-positive input.
 */
export function feeConversionProbeChunks(amountAtomic: bigint): ReadonlyArray<bigint> {
  if (amountAtomic <= 0n) return [];
  const chunks: bigint[] = [amountAtomic];
  let previous = amountAtomic;
  for (const divisor of FEE_CONVERSION_PROBE_DIVISORS) {
    const chunk = settlementProbeChunk(amountAtomic, divisor);
    if (!isUsableProbeChunk(chunk, amountAtomic, previous)) continue;
    chunks.push(chunk);
    previous = chunk;
  }
  return chunks;
}

const STRING_TAG = "[object String]";
const FEE_CONVERSION_IMPACT_ERROR_RE = /price impact exceeds|price_impact_exceeded/i;

function isStringLike<T>(value: T): value is string & T {
  return Object.prototype.toString.call(value) === STRING_TAG;
}

function isObjectLike<T>(value: T): value is T & object {
  return (
    value !== null && value !== undefined && value instanceof Object && !(value instanceof Function)
  );
}

function nodeIndicatesImpact<T>(node: T): boolean {
  if (isStringLike(node)) return FEE_CONVERSION_IMPACT_ERROR_RE.test(node);
  if (!isObjectLike(node)) return false;
  const reason = "reason" in node ? node.reason : null;
  if (isStringLike(reason) && reason === "price_impact_exceeded") return true;
  const message = "message" in node ? node.message : null;
  return isStringLike(message) && FEE_CONVERSION_IMPACT_ERROR_RE.test(message);
}

/**
 * True when a conversion error is Jupiter's price-impact ceiling (or any
 * wrapped cause carrying it): the signal that a smaller dyadic chunk may
 * quote within the cap. Transient/transport errors return false so the row
 * backs off instead of slicing the sale.
 */
export function isFeeConversionImpactError<T>(error: T): boolean {
  let current: T = error;
  for (let depth = 0; depth < 6; depth += 1) {
    if (nodeIndicatesImpact(current)) return true;
    if (!isObjectLike(current) || !("cause" in current)) return false;
    // SAFETY: `cause` is the standard Error cause chain; every node is
    // re-validated at the top of the next loop iteration before use.
    current = current.cause as T;
  }
  return false;
}

function getPendingRow(db: Database, id: string): FeeConversionPendingRow | null {
  return queryOne<FeeConversionPendingRow>(
    db,
    "SELECT * FROM fee_conversion_pending WHERE id = ?",
    id,
  );
}

function listPendingRows(
  db: Database,
  filter: { readonly status?: FeeConversionPendingStatus; readonly positionId?: string } = {},
): ReadonlyArray<FeeConversionPendingRecord> {
  const clauses: string[] = [];
  const params: Array<string> = [];
  if (filter.status !== undefined) {
    clauses.push("status = ?");
    params.push(filter.status);
  }
  if (filter.positionId !== undefined) {
    clauses.push("position_id = ?");
    params.push(filter.positionId);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = queryAll<FeeConversionPendingRow>(
    db,
    `SELECT * FROM fee_conversion_pending ${where} ORDER BY created_at ASC, id ASC`,
    ...params,
  );
  return rows.map(rowToRecord);
}

function listDuePendingRows(
  db: Database,
  input: { readonly nowMs: number; readonly limit?: number },
): ReadonlyArray<FeeConversionPendingRecord> {
  const rawLimit = input.limit ?? FEE_CONVERSION_DEFAULT_DUE_LIMIT;
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(200, Math.floor(rawLimit)))
    : FEE_CONVERSION_DEFAULT_DUE_LIMIT;
  const rows = queryAll<FeeConversionPendingRow>(
    db,
    `SELECT * FROM fee_conversion_pending
      WHERE status IN ('pending', 'partial') AND next_retry_at <= ?
        AND (claim_owner IS NULL OR claim_expires_at IS NULL OR claim_expires_at <= ?)
      ORDER BY next_retry_at ASC, created_at ASC, id ASC
      LIMIT ?`,
    input.nowMs,
    input.nowMs,
    limit,
  );
  return rows.map(rowToRecord);
}

function scaledRemainingUsd(
  estimatedUsd: number | null,
  beforeAtomic: bigint,
  remainingAtomic: bigint,
): number | null {
  if (estimatedUsd === null || !Number.isFinite(estimatedUsd)) return null;
  if (beforeAtomic <= 0n) return null;
  const ratio = Number(remainingAtomic) / Number(beforeAtomic);
  const scaled = estimatedUsd * ratio;
  return Number.isFinite(scaled) ? scaled : null;
}

function enqueuePendingRow(
  db: Database,
  input: {
    readonly positionId: string;
    readonly poolAddress: string;
    readonly mint: string;
    readonly amountAtomic: bigint;
    readonly estimatedUsd: number | null;
    readonly error: string;
    readonly nowMs?: number;
  },
): FeeConversionPendingRecord {
  if (input.amountAtomic <= 0n) {
    throw new Error("fee_conversion_pending amount_atomic must be positive");
  }
  if (
    input.positionId.trim().length === 0 ||
    input.poolAddress.trim().length === 0 ||
    input.mint.trim().length === 0
  ) {
    throw new Error("fee_conversion_pending identity fields must be non-empty");
  }
  const nowMs = input.nowMs ?? Date.now();
  const estimatedUsd =
    input.estimatedUsd !== null && Number.isFinite(input.estimatedUsd) && input.estimatedUsd >= 0
      ? input.estimatedUsd
      : null;
  return db.transaction((): FeeConversionPendingRecord => {
    const existing = queryOne<FeeConversionPendingRow>(
      db,
      `SELECT * FROM fee_conversion_pending
        WHERE position_id = ? AND pool_address = ? AND mint = ?
          AND status IN ('pending', 'partial')
        ORDER BY created_at ASC LIMIT 1`,
      input.positionId,
      input.poolAddress,
      input.mint,
    );
    if (existing !== null) {
      const mergedAmount = BigInt(existing.amount_atomic) + input.amountAtomic;
      const existingUsd = existing.estimated_usd;
      const mergedUsd =
        existingUsd !== null && estimatedUsd !== null ? existingUsd + estimatedUsd : null;
      runOne(
        db,
        `UPDATE fee_conversion_pending
            SET amount_atomic = ?, estimated_usd = ?, last_error = ?, updated_at = ?
          WHERE id = ?`,
        mergedAmount.toString(),
        mergedUsd,
        input.error,
        nowMs,
        existing.id,
      );
      const updated = getPendingRow(db, existing.id);
      if (updated === null) throw new Error("fee_conversion_pending row vanished during upsert");
      return rowToRecord(updated);
    }
    const id = randomUUID();
    runOne(
      db,
      `INSERT INTO fee_conversion_pending (
         id, position_id, pool_address, mint, amount_atomic, estimated_usd,
         attempts, max_attempts, last_error, status, created_at, updated_at, next_retry_at
       ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, 'pending', ?, ?, ?)`,
      id,
      input.positionId,
      input.poolAddress,
      input.mint,
      input.amountAtomic.toString(),
      estimatedUsd,
      FEE_CONVERSION_DEFAULT_MAX_ATTEMPTS,
      input.error,
      nowMs,
      nowMs,
      nowMs + feeConversionRetryDelayMs(0),
    );
    const inserted = getPendingRow(db, id);
    if (inserted === null) throw new Error("fee_conversion_pending row missing after insert");
    return rowToRecord(inserted);
  })();
}

function applyFailedAttempt(
  db: Database,
  row: FeeConversionPendingRow,
  input: { readonly nowMs: number; readonly error: string },
): void {
  const attempts = Number(row.attempts) + 1;
  const terminal = attempts >= Number(row.max_attempts);
  const status = terminal ? "terminal" : row.status;
  const nextRetryAt = terminal ? 0 : input.nowMs + feeConversionRetryDelayMs(attempts);
  runOne(
    db,
    `UPDATE fee_conversion_pending
        SET attempts = ?, last_error = ?, status = ?, updated_at = ?, next_retry_at = ?,
            claim_owner = NULL, claim_expires_at = NULL
      WHERE id = ?`,
    attempts,
    input.error,
    status,
    input.nowMs,
    nextRetryAt,
    row.id,
  );
}

function applyConvertedAttempt(
  db: Database,
  row: FeeConversionPendingRow,
  input: { readonly nowMs: number; readonly convertedAmountAtomic: bigint },
): void {
  const current = BigInt(row.amount_atomic);
  const converted = input.convertedAmountAtomic;
  if (converted <= 0n || converted > current) {
    throw new Error(
      `fee_conversion_pending converted amount ${converted.toString()} invalid for ${current.toString()}`,
    );
  }
  const remaining = current - converted;
  if (remaining <= 0n) {
    runOne(
      db,
      `UPDATE fee_conversion_pending
          SET amount_atomic = '0', estimated_usd = 0, attempts = 0, last_error = NULL,
              status = 'converted', updated_at = ?, next_retry_at = 0,
              claim_owner = NULL, claim_expires_at = NULL, tx_signature = NULL,
              inflight_amount_atomic = NULL
        WHERE id = ?`,
      input.nowMs,
      row.id,
    );
    return;
  }
  const remainingUsd = scaledRemainingUsd(row.estimated_usd, current, remaining);
  runOne(
    db,
    `UPDATE fee_conversion_pending
        SET amount_atomic = ?, estimated_usd = ?, attempts = 0, last_error = NULL,
            status = 'partial', updated_at = ?, next_retry_at = ?,
            claim_owner = NULL, claim_expires_at = NULL, tx_signature = NULL,
            inflight_amount_atomic = NULL
      WHERE id = ?`,
    remaining.toString(),
    remainingUsd,
    input.nowMs,
    input.nowMs + feeConversionRetryDelayMs(0),
    row.id,
  );
}

function recordPendingAttempt(
  db: Database,
  input: {
    readonly id: string;
    readonly nowMs: number;
    readonly outcome: FeeConversionPendingAttemptOutcome;
    readonly claimOwner?: string;
  },
): FeeConversionPendingRecord | null {
  return db.transaction((): FeeConversionPendingRecord | null => {
    const row = getPendingRow(db, input.id);
    if (row === null) return null;
    if (row.status !== "pending" && row.status !== "partial") return rowToRecord(row);
    if (
      input.claimOwner !== undefined &&
      row.claim_owner !== null &&
      row.claim_owner !== input.claimOwner
    ) {
      return rowToRecord(row);
    }
    if (input.outcome.kind === "failed") {
      applyFailedAttempt(db, row, { nowMs: input.nowMs, error: input.outcome.error });
    } else {
      applyConvertedAttempt(db, row, {
        nowMs: input.nowMs,
        convertedAmountAtomic: input.outcome.convertedAmountAtomic,
      });
    }
    const updated = getPendingRow(db, row.id);
    return updated === null ? null : rowToRecord(updated);
  })();
}

/**
 * Migration v58: durable queue for claimed-fee conversion legs that failed
 * (Jupiter >100bps impact or transient errors) so unconverted wallet tokens
 * are retried with bounded dyadic chunking instead of staying stranded.
 * Idempotent (CREATE ... IF NOT EXISTS).
 */
function ensureFeeConversionPendingTable(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS fee_conversion_pending (
      id TEXT PRIMARY KEY,
      position_id TEXT NOT NULL,
      pool_address TEXT NOT NULL,
      mint TEXT NOT NULL,
      amount_atomic TEXT NOT NULL,
      estimated_usd REAL,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 6,
      last_error TEXT,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'partial', 'converted', 'terminal')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      next_retry_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_fee_conversion_pending_due
      ON fee_conversion_pending(status, next_retry_at);
    CREATE INDEX IF NOT EXISTS idx_fee_conversion_pending_position
      ON fee_conversion_pending(position_id, mint, status);
  `);
}

export const feeConversionQueueMigration = {
  version: 58,
  name: "fee_conversion_pending_queue",
  up: ensureFeeConversionPendingTable,
} as const;

function ensureFeeConversionInFlightColumns(db: Database): void {
  const existing = new Set(
    db
      .query<{ name: string }, []>("PRAGMA table_info(fee_conversion_pending)")
      .all()
      .map((row) => row.name),
  );
  const columns: ReadonlyArray<[string, string]> = [
    ["tx_signature", "TEXT"],
    ["inflight_amount_atomic", "TEXT"],
    ["claim_owner", "TEXT"],
    ["claim_expires_at", "INTEGER"],
  ];
  for (const [name, type] of columns) {
    if (!existing.has(name)) {
      db.exec(`ALTER TABLE fee_conversion_pending ADD COLUMN ${name} ${type}`);
    }
  }
  const duplicateGroups = db
    .query<{ position_id: string; pool_address: string; mint: string }, []>(
      `SELECT position_id, pool_address, mint FROM fee_conversion_pending
        WHERE status IN ('pending', 'partial')
        GROUP BY position_id, pool_address, mint HAVING COUNT(*) > 1`,
    )
    .all();
  for (const group of duplicateGroups) {
    const rows = db
      .query<
        { id: string; amount_atomic: string; estimated_usd: number | null },
        [string, string, string]
      >(
        `SELECT id, amount_atomic, estimated_usd FROM fee_conversion_pending
          WHERE position_id = ? AND pool_address = ? AND mint = ?
            AND status IN ('pending', 'partial')
          ORDER BY created_at ASC, id ASC`,
      )
      .all(group.position_id, group.pool_address, group.mint);
    const first = rows[0];
    if (first === undefined) continue;
    let total = 0n;
    let usd: number | null = 0;
    for (const row of rows) {
      total += BigInt(row.amount_atomic);
      usd = usd === null || row.estimated_usd === null ? null : usd + row.estimated_usd;
    }
    db.query(
      "UPDATE fee_conversion_pending SET amount_atomic = ?, estimated_usd = ? WHERE id = ?",
    ).run(total.toString(), usd, first.id);
    for (const row of rows.slice(1)) {
      db.query("DELETE FROM fee_conversion_pending WHERE id = ?").run(row.id);
    }
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_fee_conversion_pending_active
      ON fee_conversion_pending(position_id, pool_address, mint)
      WHERE status IN ('pending', 'partial');
    CREATE INDEX IF NOT EXISTS idx_fee_conversion_pending_claim
      ON fee_conversion_pending(claim_expires_at);
  `);
}

export const feeConversionInFlightMigration = {
  version: 59,
  name: "fee_conversion_pending_in_flight",
  up: ensureFeeConversionInFlightColumns,
} as const;

/** Repository store composed into DbLive (and directly testable on a Database). */
export function createFeeConversionQueueStore(db: Database) {
  return {
    enqueueFeeConversionPending: (input: {
      readonly positionId: string;
      readonly poolAddress: string;
      readonly mint: string;
      readonly amountAtomic: bigint;
      readonly estimatedUsd: number | null;
      readonly error: string;
      readonly nowMs?: number;
    }): Effect.Effect<FeeConversionPendingRecord, Error> =>
      tryDb(() => enqueuePendingRow(db, input)),
    listDueFeeConversionPending: (input: {
      readonly nowMs: number;
      readonly limit?: number;
    }): Effect.Effect<ReadonlyArray<FeeConversionPendingRecord>, Error> =>
      tryDb(() => listDuePendingRows(db, input)),
    listFeeConversionPending: (filter?: {
      readonly status?: FeeConversionPendingStatus;
      readonly positionId?: string;
    }): Effect.Effect<ReadonlyArray<FeeConversionPendingRecord>, Error> =>
      tryDb(() => listPendingRows(db, filter)),
    recordFeeConversionAttempt: (input: {
      readonly id: string;
      readonly nowMs: number;
      readonly outcome: FeeConversionPendingAttemptOutcome;
      readonly claimOwner?: string;
    }): Effect.Effect<FeeConversionPendingRecord | null, Error> =>
      tryDb(() => recordPendingAttempt(db, input)),
    claimFeeConversionPending: (input: {
      readonly id: string;
      readonly owner: string;
      readonly nowMs: number;
      readonly leaseExpiresAt: number;
    }): Effect.Effect<boolean, Error> =>
      tryDb(
        () =>
          runOne(
            db,
            `UPDATE fee_conversion_pending
                SET claim_owner = ?, claim_expires_at = ?, updated_at = ?
              WHERE id = ?
                AND status IN ('pending', 'partial')
                AND next_retry_at <= ?
                AND (claim_owner IS NULL OR claim_expires_at IS NULL
                     OR claim_expires_at <= ? OR claim_owner = ?)`,
            input.owner,
            input.leaseExpiresAt,
            input.nowMs,
            input.id,
            input.nowMs,
            input.nowMs,
            input.owner,
          ) > 0,
      ),
    releaseFeeConversionPendingClaim: (input: {
      readonly id: string;
      readonly owner: string;
    }): Effect.Effect<void, Error> =>
      tryDb(() => {
        runOne(
          db,
          "UPDATE fee_conversion_pending SET claim_owner = NULL, claim_expires_at = NULL WHERE id = ? AND claim_owner = ?",
          input.id,
          input.owner,
        );
      }),
    markFeeConversionPendingBroadcast: (input: {
      readonly id: string;
      readonly owner: string;
      readonly signature: string;
      readonly inflightAmountAtomic: string;
      readonly nowMs: number;
    }): Effect.Effect<boolean, Error> =>
      tryDb(
        () =>
          runOne(
            db,
            `UPDATE fee_conversion_pending
                SET tx_signature = ?, inflight_amount_atomic = ?, updated_at = ?
              WHERE id = ? AND (claim_owner IS NULL OR claim_owner = ?)`,
            input.signature,
            input.inflightAmountAtomic,
            input.nowMs,
            input.id,
            input.owner,
          ) > 0,
      ),
  };
}
