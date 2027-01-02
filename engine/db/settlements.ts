import type {
  DbSettlementsApi,
  FeeConversionLineageInput,
  SettlementActualizationInput,
} from "../contracts/db-settlements.js";
import * as Effect from "effect/Effect";
import type { Database } from "bun:sqlite";
import { randomUUID } from "crypto";
import { assertValidSettlementInput, InvariantViolationError } from "../invariants.js";
import type {
  JsonValue,
  SettlementAsset,
  SettlementJobRecord,
  SettlementJobStatus,
} from "../types.js";
import {
  type ContractErrorFactory,
  DbRow,
  queryAll,
  queryOne,
  runOne,
  serializeJson,
  type SqlValue,
} from "./context.js";
import { runPositionCloseHooks } from "./close-hooks.js";

/** First EXIT event row for a position (audit-order: oldest created_at). */
interface ExitEventDbRow {
  readonly id: string;
  readonly pool_address: string;
  readonly position_pubkey: string | null;
  readonly value_usd: number | null;
  readonly price: number | null;
  readonly metadata: string | null;
}

/** JSON object shape of a stored event metadata payload. */
type JsonObject = { readonly [key: string]: JsonValue };

/** Parse stored event metadata into a plain object (unreadable → empty). */
function parseEventMetadata(raw: string | null): JsonObject {
  if (raw === null) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Object.prototype.toString.call(parsed) !== "[object Object]") return {};
    // SAFETY: The preceding branch establishes a plain JSON object at this I/O boundary.
    return parsed as JsonObject;
  } catch {
    return {};
  }
}

/** EXIT metadata rewritten for an actualization (residual costs + provenance). */
function actualizedExitMetadata(
  exit: ExitEventDbRow,
  actualization: SettlementActualizationInput,
  finalizedAt: number,
  deltaUsd: number,
) {
  return {
    ...parseEventMetadata(exit.metadata),
    modeledCostsUsd: actualization.residualModeledCostsUsd,
    realizedPnlUsd: actualization.toUsd,
    realizedPnlSol: actualization.toSol,
    settlementActualized: {
      from: actualization.fromUsd,
      to: actualization.toUsd,
      fromSol: actualization.fromSol,
      toSol: actualization.toSol,
      at: finalizedAt,
      deltaUsd,
      modeledCostsUsd: actualization.residualModeledCostsUsd,
      negativeResidual: actualization.negativeResidual,
    },
  };
}

/** Event-row fields for the adjustment CLAIM (EXIT event wins, position row backs up). */
function actualizedClaimEventFields(db: Database, positionId: string, exit: ExitEventDbRow | null) {
  if (exit !== null && exit.position_pubkey !== null) {
    return {
      poolAddress: exit.pool_address,
      positionPubKey: exit.position_pubkey,
      price: exit.price,
      withdrawnNetUsd: exit.value_usd,
    };
  }
  const positionRow = queryOne<{ pool_address: string; position_pubkey: string | null }>(
    db,
    "SELECT pool_address, position_pubkey FROM positions WHERE position_id = ?",
    positionId,
  );
  if (exit !== null) {
    return {
      poolAddress: exit.pool_address,
      positionPubKey: positionRow?.position_pubkey ?? null,
      price: exit.price,
      withdrawnNetUsd: exit.value_usd,
    };
  }
  return {
    poolAddress: positionRow?.pool_address ?? "",
    positionPubKey: positionRow?.position_pubkey ?? null,
    price: null,
    withdrawnNetUsd: null,
  };
}

/** Append the CLAIM/`settlement_actualized` adjustment event for one revision. */
function insertSettlementActualizedEvent(
  db: Database,
  input: {
    readonly positionId: string;
    readonly finalizedAt: number;
    readonly jobIds: ReadonlyArray<string>;
    readonly actualization: SettlementActualizationInput;
    readonly deltaUsd: number;
    readonly fields: ReturnType<typeof actualizedClaimEventFields>;
  },
): void {
  const { actualization, fields } = input;
  runOne(
    db,
    `INSERT INTO position_events (
       id, pool_address, position_pubkey, position_id, event,
       value_usd, fees_usd, price, metadata, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    randomUUID(),
    fields.poolAddress,
    fields.positionPubKey,
    input.positionId,
    "CLAIM",
    input.deltaUsd,
    null,
    fields.price,
    serializeJson({
      kind: "settlement_actualized",
      fromUsd: actualization.fromUsd,
      toUsd: actualization.toUsd,
      deltaUsd: input.deltaUsd,
      fromSol: actualization.fromSol,
      toSol: actualization.toSol,
      jobIds: [...input.jobIds],
      at: input.finalizedAt,
      residualModeledCostsUsd: actualization.residualModeledCostsUsd,
      negativeResidual: actualization.negativeResidual,
      withdrawnNetUsd: fields.withdrawnNetUsd,
    }),
    input.finalizedAt,
  );
}

/**
 * Apply a settlement actualization inside the finalize transaction: rewrite
 * the EXIT event's modeledCostsUsd to the residual that keeps the audit
 * identity exact for the actual realized, stamp the actual figures +
 * provenance, and append the CLAIM/`settlement_actualized` adjustment
 * event. The position row itself is updated by the caller.
 */
function applySettlementActualization(
  db: Database,
  input: {
    readonly positionId: string;
    readonly finalizedAt: number;
    readonly jobIds: ReadonlyArray<string>;
    readonly actualization: SettlementActualizationInput;
  },
): void {
  const deltaUsd = input.actualization.toUsd - input.actualization.fromUsd;
  const exit = queryOne<ExitEventDbRow>(
    db,
    `SELECT id, pool_address, position_pubkey, value_usd, price, metadata
       FROM position_events
      WHERE position_id = ? AND event = 'EXIT'
      ORDER BY created_at ASC, rowid ASC LIMIT 1`,
    input.positionId,
  );
  if (exit !== null) {
    const metadata = actualizedExitMetadata(exit, input.actualization, input.finalizedAt, deltaUsd);
    runOne(
      db,
      "UPDATE position_events SET metadata = ? WHERE id = ?",
      serializeJson(metadata),
      exit.id,
    );
  }
  insertSettlementActualizedEvent(db, {
    positionId: input.positionId,
    finalizedAt: input.finalizedAt,
    jobIds: input.jobIds,
    actualization: input.actualization,
    deltaUsd,
    fields: actualizedClaimEventFields(db, input.positionId, exit),
  });
}

/**
 * Consume the terminal lineage rows this finalize transaction still finds
 * eligible, returning how many rows it transitioned and the claim-time USD
 * those rows actually carried.
 *
 * The `status = 'terminal'` guard on the UPDATE is the exactly-once fence: a
 * second finalize (or a concurrent worker that already consumed the row) sees
 * no eligible row, so `rows` is 0 and nothing is debited. The booked USD is
 * read from the SAME rows in the same transaction — never from the caller's
 * snapshot — so the debit can only ever remove a booking that was provably
 * still in the ledger.
 */
function consumeTerminalLineageRows(
  db: Database,
  input: { readonly pendingIds: ReadonlyArray<string>; readonly finalizedAt: number },
) {
  let rows = 0;
  let bookedUsd = 0;
  for (const id of input.pendingIds) {
    const pending = queryOne<{ estimated_usd: number | null }>(
      db,
      "SELECT estimated_usd FROM fee_conversion_pending WHERE id = ? AND status = 'terminal'",
      id,
    );
    if (pending === null) continue;
    const consumed = runOne(
      db,
      `UPDATE fee_conversion_pending
          SET status = 'converted', amount_atomic = '0', estimated_usd = 0, attempts = 0,
              last_error = 'superseded by settlement sale', updated_at = ?, next_retry_at = 0,
              claim_owner = NULL, claim_expires_at = NULL, tx_signature = NULL,
              inflight_amount_atomic = NULL
        WHERE id = ? AND status = 'terminal'`,
      input.finalizedAt,
      id,
    );
    if (consumed === 0) continue;
    rows += consumed;
    const usd = pending.estimated_usd;
    if (usd !== null && Number.isFinite(usd) && usd > 0) bookedUsd += usd;
  }
  return { rows, bookedUsd };
}

/**
 * Consume conversion-lineage inventory inside the finalize transaction.
 *
 * A terminal `fee_conversion_pending` row is inventory the retry budget gave
 * up on; when a confirmed settlement sale sold that inventory, the claim-time
 * accrual it still carries was replaced by the sale proceeds. Three writes,
 * atomically with the finalize:
 *
 *  1. transition the terminal rows to `converted` (amount 0) so a later
 *     finalize can never lineage the same booking twice, and so the orphan
 *     sweep stops reserving inventory that no longer exists;
 *  2. debit `cumulative_fees_claimed_usd` by the booking THE TRANSACTION JUST
 *     CONSUMED — not by the caller's requested amount. The audit identity
 *     `realized = withdrawn + priorFees + rewards − deposit − costs` must keep
 *     holding against the STORED fee total, so the debit can never outlive the
 *     rows that carried it: an already-consumed (or concurrently consumed) id
 *     contributes 0 and a finalize with no eligible row debits nothing
 *     (floored at 0 for a booking already reduced by a conversion shortfall);
 *  3. stamp `feeConversionLineage` on the EXIT event so the replacement is
 *     visible next to the close facts it changed.
 */
function applyFeeConversionLineage(
  db: Database,
  input: {
    readonly positionId: string;
    readonly finalizedAt: number;
    readonly lineage: FeeConversionLineageInput;
  },
): void {
  const { lineage } = input;
  if (lineage.bookedUsd <= 0) return;
  const consumed = consumeTerminalLineageRows(db, {
    pendingIds: lineage.pendingIds,
    finalizedAt: input.finalizedAt,
  });
  if (consumed.rows === 0 || consumed.bookedUsd <= 0) return;
  runOne(
    db,
    "UPDATE positions SET cumulative_fees_claimed_usd = MAX(0, COALESCE(cumulative_fees_claimed_usd, 0) - ?) WHERE position_id = ?",
    consumed.bookedUsd,
    input.positionId,
  );
  const exit = queryOne<ExitEventDbRow>(
    db,
    `SELECT id, pool_address, position_pubkey, value_usd, price, metadata
       FROM position_events
      WHERE position_id = ? AND event = 'EXIT'
      ORDER BY created_at ASC, rowid ASC LIMIT 1`,
    input.positionId,
  );
  if (exit === null) return;
  runOne(
    db,
    "UPDATE position_events SET metadata = ? WHERE id = ?",
    serializeJson({
      ...parseEventMetadata(exit.metadata),
      feeConversionLineage: {
        bookedUsd: lineage.bookedUsd,
        debitedUsd: consumed.bookedUsd,
        pendingIds: [...lineage.pendingIds],
        consumedRows: consumed.rows,
        at: input.finalizedAt,
      },
    }),
    exit.id,
  );
}

function parseSettlementJobStatus(
  value: string,
  contractError: ContractErrorFactory,
): SettlementJobStatus {
  switch (value) {
    case "pending":
    case "prepared":
    case "submitted":
    case "confirmed":
    case "retryable":
    case "terminal":
      return value;
    default:
      throw contractError({
        entity: "settlement_job",
        field: "status",
        value,
      });
  }
}

function parseSettlementAsset(value: string, contractError: ContractErrorFactory): SettlementAsset {
  if (value === "SOL") return value;
  throw contractError({
    entity: "settlement_job",
    field: "destination_asset",
    value,
  });
}

/** Claim-lease fields of a stored row (absent on pre-v50 rows). */
function settlementClaimFields(row: DbRow) {
  return {
    ...(row.claim_owner != null ? { claimOwner: String(row.claim_owner) } : undefined),
    ...(row.claim_expires_at != null
      ? { claimExpiresAt: Number(row.claim_expires_at) }
      : undefined),
  };
}

interface LastValidBlockHeightFields {
  readonly lastValidBlockHeight?: number;
}

function lastValidBlockHeightField(row: DbRow): LastValidBlockHeightFields {
  if (row.last_valid_block_height == null) return {};
  return { lastValidBlockHeight: Number(row.last_valid_block_height) };
}

function nullableNumber(value: SqlValue | null | undefined): number | null {
  return value == null ? null : Number(value);
}

function rowPositionId(row: DbRow): string | null {
  return row.position_id == null ? null : String(row.position_id);
}

function withAttributionKey(record: SettlementJobRecord, row: DbRow): SettlementJobRecord {
  if (row.attribution_key == null) return record;
  return { ...record, attributionKey: String(row.attribution_key) };
}

function rowToSettlementJob(row: DbRow, contractError: ContractErrorFactory): SettlementJobRecord {
  return withAttributionKey(
    {
      id: String(row.id),
      walletAddress: String(row.wallet_address),
      agentInstanceId: String(row.agent_instance_id),
      positionId: rowPositionId(row),
      poolAddress: String(row.pool_address),
      tokenMint: String(row.token_mint),
      amountAtomic: String(row.amount_atomic),
      destinationAsset: parseSettlementAsset(String(row.destination_asset), contractError),
      status: parseSettlementJobStatus(String(row.status), contractError),
      attempts: Number(row.attempts),
      nextRetryAt: row.next_retry_at === null ? null : Number(row.next_retry_at),
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      txSignature: row.tx_signature === null ? null : String(row.tx_signature as unknown),
      ...lastValidBlockHeightField(row),
      confirmedOutputAtomic:
        // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
        row.confirmed_output_atomic == null ? null : String(row.confirmed_output_atomic as unknown),
      outputUsd: nullableNumber(row.output_usd),
      executionCostUsd: nullableNumber(row.execution_cost_usd),
      finalizedAt: nullableNumber(row.finalized_at),
      realizedPnlUsd: nullableNumber(row.realized_pnl_usd),
      ...(row.chunk_remainder_atomic != null
        ? { chunkRemainderAtomic: String(row.chunk_remainder_atomic) }
        : undefined),
      ...settlementClaimFields(row),
      expiresAt: Number(row.expires_at),
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      error: row.error === null ? null : String(row.error as unknown),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    },
    row,
  );
}

/** Synthetic attribution namespaces: a settlement job with one of these keys
 * has no `positions` row, so it is stored in `attribution_key`, never in the
 * `position_id` foreign key. */
const SYNTHETIC_ATTRIBUTION_PREFIXES = ["orphan:", "rollback:"] as const;

function syntheticAttributionKey(value: string | null | undefined): string | null {
  if (value == null) return null;
  return SYNTHETIC_ATTRIBUTION_PREFIXES.some((prefix) => value.startsWith(prefix)) ? value : null;
}

interface SettlementJobLink {
  readonly positionId: string | null;
  readonly attributionKey: string | null;
}

function settlementJobLink(job: SettlementJobRecord): SettlementJobLink {
  if (job.attributionKey != null) {
    return { positionId: null, attributionKey: job.attributionKey };
  }
  const synthetic = syntheticAttributionKey(job.positionId);
  if (synthetic !== null) return { positionId: null, attributionKey: synthetic };
  return { positionId: job.positionId, attributionKey: null };
}

type SettlementStore = Pick<
  DbSettlementsApi,
  | "finalizeSettlementGroup"
  | "claimSettlementJob"
  | "releaseSettlementJobClaim"
  | "saveSettlementJob"
  | "createSettlementJob"
  | "reviveTerminalSettlementJob"
  | "getSettlementJob"
  | "listSettlementJobs"
>;

function stampFinalizedSettlementJobs(
  db: Database,
  input: {
    readonly jobIds: ReadonlyArray<string>;
    readonly finalizedAt: number;
    readonly realizedPnlUsd: number | null;
    readonly refinalize?: boolean | undefined;
  },
): void {
  const sql = input.refinalize
    ? "UPDATE settlement_jobs SET finalized_at = ?, realized_pnl_usd = ? WHERE id = ? AND status IN ('confirmed', 'terminal')"
    : "UPDATE settlement_jobs SET finalized_at = ?, realized_pnl_usd = ? WHERE id = ? AND status IN ('confirmed', 'terminal') AND finalized_at IS NULL";
  for (const jobId of input.jobIds) {
    const changed = runOne(db, sql, input.finalizedAt, input.realizedPnlUsd, jobId);
    if (changed === 0) {
      throw new Error(
        `finalizeSettlementGroup latch: settlement job ${jobId} is not an unfinalized confirmed job`,
      );
    }
  }
}

export function createSettlementStore(
  db: Database,
  contractError: ContractErrorFactory,
): SettlementStore {
  return {
    finalizeSettlementGroup: (input) =>
      Effect.try({
        try: () => {
          assertValidSettlementInput(input.positionId, input.realizedPnlUsd, {
            fn: "finalizeSettlementGroup",
          });
          db.transaction(() => {
            const actualization = input.settlementActualization;
            if (actualization) {
              // Actualization revises the booked figure in place: the
              // original close time stands (COALESCE), the EXIT event
              // residual + adjustment event are rewritten below.
              runOne(
                db,
                "UPDATE positions SET closed_at = COALESCE(closed_at, ?), realized_pnl_usd = ?, realized_pnl_sol = COALESCE(?, realized_pnl_sol), settlement_direct_leg_proceeds_usd = COALESCE(?, settlement_direct_leg_proceeds_usd), close_pending_verification_at = NULL WHERE position_id = ?",
                input.finalizedAt,
                input.realizedPnlUsd,
                input.realizedPnlSol ?? null,
                input.settlementDirectLegProceedsUsd ?? null,
                input.positionId,
              );
              if (input.signalSnapshotId !== null) {
                // Correct the training outcome only when it still holds
                // the booked (pre-actualization) figure.
                runOne(
                  db,
                  "UPDATE signal_snapshots SET outcome_pnl_usd = ?, outcome_recorded_at = ? WHERE id = ? AND outcome_pnl_usd = ?",
                  actualization.toUsd,
                  input.finalizedAt,
                  input.signalSnapshotId,
                  actualization.fromUsd,
                );
              }
              applySettlementActualization(db, {
                positionId: input.positionId,
                finalizedAt: input.finalizedAt,
                jobIds: input.jobIds,
                actualization,
              });
            } else {
              // Re-finalization is idempotent: the original close time
              // stands (COALESCE), matching the actualization branch.
              runOne(
                db,
                "UPDATE positions SET closed_at = COALESCE(closed_at, ?), realized_pnl_usd = ?, realized_pnl_sol = COALESCE(?, realized_pnl_sol), settlement_direct_leg_proceeds_usd = COALESCE(?, settlement_direct_leg_proceeds_usd), close_pending_verification_at = NULL WHERE position_id = ?",
                input.finalizedAt,
                input.realizedPnlUsd,
                input.realizedPnlSol ?? null,
                input.settlementDirectLegProceedsUsd ?? null,
                input.positionId,
              );
              if (input.signalSnapshotId !== null && input.realizedPnlUsd !== null) {
                // First-writer wins (see recordSignalOutcome): settlement
                // finalization may re-book a snapshot an attributed close
                // already labelled — same value, never an overwrite.
                runOne(
                  db,
                  "UPDATE signal_snapshots SET outcome_pnl_usd = ?, outcome_recorded_at = ? WHERE id = ? AND outcome_pnl_usd IS NULL",
                  input.realizedPnlUsd,
                  input.finalizedAt,
                  input.signalSnapshotId,
                );
              }
            }
            // The replaced claim-time accrual is debited in the same
            // transaction that books the settlement figure (and before the
            // EXIT provenance stamp below) so the stored fee total the audit
            // re-derives from always matches the realized it is checked with.
            if (input.feeConversionLineage) {
              applyFeeConversionLineage(db, {
                positionId: input.positionId,
                finalizedAt: input.finalizedAt,
                lineage: input.feeConversionLineage,
              });
            }
            stampFinalizedSettlementJobs(db, input);
            // Finalization re-stamps observed labels when the initial close
            // raced ahead of snapshot capture (idempotent: first stamp wins).
            runPositionCloseHooks(db, input.positionId, input.finalizedAt);
          }).immediate();
        },
        catch: (error) =>
          error instanceof InvariantViolationError
            ? error
            : new Error(
                `finalizeSettlementGroup failed: ${error instanceof Error ? error.message : String(error)}`,
              ),
      }),

    claimSettlementJob: (input) =>
      // Single-statement conditional UPDATE: SQLite makes it atomic, so two
      // workers racing the same due row cannot both transition the claim.
      // `status != 'terminal'` (not "not confirmed"): a legacy confirmed row
      // with NULL output fields still needs broadcast-resolution recovery,
      // and fully-recorded confirmed rows are skipped by the processor
      // before it ever claims. Same-owner claims renew the lease (the
      // pre-submit fence revalidation); an expired lease is stealable so a
      // crashed worker's job becomes reclaimable without operator action.
      Effect.try({
        try: () =>
          runOne(
            db,
            `UPDATE settlement_jobs
                SET claim_owner = ?, claim_expires_at = ?, updated_at = ?
              WHERE id = ?
                AND status != 'terminal'
                AND NOT (
                  status = 'confirmed'
                  AND chunk_remainder_atomic IS NULL
                  AND confirmed_output_atomic IS NOT NULL
                  AND output_usd IS NOT NULL
                  AND execution_cost_usd IS NOT NULL
                )
                AND (next_retry_at IS NULL OR next_retry_at <= ?)
                AND (claim_owner IS NULL OR claim_expires_at IS NULL
                     OR claim_expires_at <= ? OR claim_owner = ?)`,
            input.owner,
            input.leaseExpiresAt,
            input.now,
            input.id,
            input.now,
            input.now,
            input.owner,
          ) > 0,
        // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
        catch: (error) => error as Error,
      }),

    releaseSettlementJobClaim: (input) =>
      // Fenced release: only the current owner clears the claim, so a stale
      // worker finishing late cannot strip a successor's lease.
      Effect.try({
        try: () =>
          runOne(
            db,
            "UPDATE settlement_jobs SET claim_owner = NULL, claim_expires_at = NULL WHERE id = ? AND claim_owner = ?",
            input.id,
            input.owner,
          ),
        // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
        catch: (error) => error as Error,
      }),

    saveSettlementJob: (job) =>
      // Effect.try (not sync): a SQLite write throw must surface as a
      // typed failure so callers' Effect.catch handles it — sync defects
      // bypass typed catches (e.g. the settlement persist warn).
      Effect.try({
        try: () => {
          const link = settlementJobLink(job);
          return runOne(
            db,
            `INSERT INTO settlement_jobs (
                id, wallet_address, agent_instance_id, position_id, attribution_key,
                pool_address,
                token_mint, amount_atomic, destination_asset, status, attempts,
                next_retry_at, tx_signature, last_valid_block_height,
                confirmed_output_atomic, output_usd,
                execution_cost_usd, finalized_at, realized_pnl_usd,
                chunk_remainder_atomic, expires_at, error, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                wallet_address = excluded.wallet_address,
                agent_instance_id = excluded.agent_instance_id,
                position_id = excluded.position_id,
                attribution_key = excluded.attribution_key,
                pool_address = excluded.pool_address,
                token_mint = excluded.token_mint,
                amount_atomic = excluded.amount_atomic,
                destination_asset = excluded.destination_asset,
                status = excluded.status,
                attempts = excluded.attempts,
                next_retry_at = excluded.next_retry_at,
                tx_signature = excluded.tx_signature,
                last_valid_block_height = excluded.last_valid_block_height,
                confirmed_output_atomic = excluded.confirmed_output_atomic,
                output_usd = excluded.output_usd,
                execution_cost_usd = excluded.execution_cost_usd,
                chunk_remainder_atomic = excluded.chunk_remainder_atomic,
                expires_at = excluded.expires_at,
                error = excluded.error,
                -- created_at is the window start the overdue check measures
                -- from. Every caller preserves it except nextOrphanSweepJob,
                -- which revives a terminal job as a NEW attempt generation and
                -- stamps a fresh one; without this the revival only lived in
                -- memory and the next cycle reloaded the stale timestamp.
                created_at = excluded.created_at,
                updated_at = excluded.updated_at
              WHERE (settlement_jobs.status <> 'confirmed'
                     OR excluded.status = 'confirmed'
                     OR settlement_jobs.output_usd IS NULL)
                AND (settlement_jobs.status <> 'terminal'
                     OR excluded.status IN ('confirmed', 'terminal'))
                -- A pre-broadcast failure may clear the prepared marker's
                -- unsent signature (stored row still status 'prepared', new
                -- row retryable/terminal with no signature); a submitted or
                -- confirmed broadcast signature stays protected.
                AND (
                  settlement_jobs.tx_signature IS NULL
                  OR excluded.tx_signature IS NOT NULL
                  OR (
                    settlement_jobs.status = 'prepared'
                    AND excluded.status IN ('retryable', 'terminal')
                  )
                  -- Proven blockhash expiry (finalized height past the
                  -- persisted lastValidBlockHeight and signature still
                  -- not_found) clears the dead broadcast evidence: a
                  -- retryable row with no signature that explicitly drops a
                  -- persisted last_valid_block_height is the only allowed
                  -- clear path.
                  OR (
                    excluded.status = 'retryable'
                    AND excluded.tx_signature IS NULL
                    AND excluded.last_valid_block_height IS NULL
                    AND settlement_jobs.last_valid_block_height IS NOT NULL
                  )
                )`,
            job.id,
            job.walletAddress,
            job.agentInstanceId,
            link.positionId,
            link.attributionKey,
            job.poolAddress,
            job.tokenMint,
            job.amountAtomic,
            job.destinationAsset,
            job.status,
            job.attempts,
            job.nextRetryAt,
            job.txSignature,
            job.lastValidBlockHeight ?? null,
            job.confirmedOutputAtomic ?? null,
            job.outputUsd ?? null,
            job.executionCostUsd ?? null,
            job.finalizedAt ?? null,
            job.realizedPnlUsd ?? null,
            job.chunkRemainderAtomic ?? null,
            job.expiresAt,
            job.error,
            job.createdAt,
            job.updatedAt,
          );
        },
        // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
        catch: (error) => error as Error,
      }),

    createSettlementJob: (job) =>
      Effect.try({
        try: () => {
          const link = settlementJobLink(job);
          return (
            runOne(
              db,
              `INSERT OR IGNORE INTO settlement_jobs (
                id, wallet_address, agent_instance_id, position_id, attribution_key,
                pool_address,
                token_mint, amount_atomic, destination_asset, status, attempts,
                next_retry_at, tx_signature, last_valid_block_height,
                confirmed_output_atomic, output_usd,
                execution_cost_usd, finalized_at, realized_pnl_usd,
                chunk_remainder_atomic, expires_at, error, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              job.id,
              job.walletAddress,
              job.agentInstanceId,
              link.positionId,
              link.attributionKey,
              job.poolAddress,
              job.tokenMint,
              job.amountAtomic,
              job.destinationAsset,
              job.status,
              job.attempts,
              job.nextRetryAt,
              job.txSignature,
              job.lastValidBlockHeight ?? null,
              job.confirmedOutputAtomic ?? null,
              job.outputUsd ?? null,
              job.executionCostUsd ?? null,
              job.finalizedAt ?? null,
              job.realizedPnlUsd ?? null,
              job.chunkRemainderAtomic ?? null,
              job.expiresAt,
              job.error,
              job.createdAt,
              job.updatedAt,
            ) > 0
          );
        },
        // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
        catch: (error) => error as Error,
      }),

    reviveTerminalSettlementJob: (job) =>
      // Strictly conditional UPDATE: only a still-terminal, signature-less row
      // with no confirmed output can be revived. A row that concurrently
      // transitioned to active/confirmed/credited matches zero rows, so a
      // stale in-memory sweep can never clobber it. Clearing finalized_at,
      // realized_pnl_usd, and the claim lease gives the revived generation a
      // clean re-finalization path.
      Effect.try({
        try: () =>
          runOne(
            db,
            `UPDATE settlement_jobs
                SET position_id = ?, attribution_key = ?, pool_address = ?, amount_atomic = ?,
                    status = ?,
                    attempts = ?, next_retry_at = ?, expires_at = ?, error = ?,
                    created_at = ?, updated_at = ?,
                    finalized_at = NULL, realized_pnl_usd = NULL,
                    claim_owner = NULL, claim_expires_at = NULL
              WHERE id = ?
                AND status = 'terminal'
                AND tx_signature IS NULL
                AND confirmed_output_atomic IS NULL`,
            settlementJobLink(job).positionId,
            settlementJobLink(job).attributionKey,
            job.poolAddress,
            job.amountAtomic,
            job.status,
            job.attempts,
            job.nextRetryAt,
            job.expiresAt,
            job.error,
            job.createdAt,
            job.updatedAt,
            job.id,
          ) > 0,
        // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
        catch: (error) => error as Error,
      }),

    getSettlementJob: (id) =>
      Effect.try({
        try: () => {
          const row = queryOne<DbRow>(db, "SELECT * FROM settlement_jobs WHERE id = ?", id);
          return row === null ? null : rowToSettlementJob(row, contractError);
        },
        // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
        catch: (error) => error as Error,
      }),

    listSettlementJobs: (walletAddress, agentInstanceId) =>
      Effect.try({
        try: () =>
          queryAll<DbRow>(
            db,
            `SELECT * FROM settlement_jobs
               WHERE wallet_address = ? AND agent_instance_id = ?
               ORDER BY created_at ASC, id ASC`,
            walletAddress,
            agentInstanceId,
          ).map((row) => rowToSettlementJob(row, contractError)),
        // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
        catch: (error) => error as Error,
      }),
  };
}
