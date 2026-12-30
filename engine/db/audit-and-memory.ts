import * as Effect from "effect/Effect";
import type { Database } from "bun:sqlite";
import { randomUUID } from "crypto";
import type {
  MemoryCategory,
  MemoryEntry,
  SystemOneBudgetReservationInput,
  SystemOneBudgetReservationRecord,
  SystemOneVerdictInput,
  SystemOneVerdictRecord,
} from "../types.js";
import { getEmbedding } from "../embeddings.js";
import type { SystemOneObservedEventLabels } from "../systemone-calibration.js";
import { hasVecMemoryTable } from "../db.js";
import { stampSystemOneObservedLabelsForPosition } from "./systemone-labels.js";
import { ensureVecMemoryKeysReady } from "./vec-memory-keys.js";
import {
  DbRow,
  VEC_MEMORY_MAX_AGE_MS,
  VEC_MEMORY_MAX_ROWS,
  VEC_MEMORY_PRUNE_CHUNK_SIZE,
  VEC_MEMORY_PRUNE_MAX_CHUNKS,
  deleteChunkedByRowid,
  isVecMemoryMissingError,
  nullableNumberColumn,
  nullableTextColumn,
  queryAll,
  queryOne,
  runInsert,
  runOne,
  SqlValue,
  tryDb,
} from "./context.js";

export interface AuditRecord {
  id: string;
  timestamp: number;
  cycleId: string;
  poolAddress: string;
  action: string;
  confidence: number;
  reasoning: string;
  metricsJson: string | null;
  riskResultJson: string | null;
  executed: boolean;
  paperTrading: boolean;
  txSignature: string | null;
  error: string | null;
  ruleIdsJson: string | null;
  policyVersion: string | null;
  positionId: string | null;
}

// oxlint-disable-next-line complexity -- flat row projection (18 nullable columns).
function rowToSystemOneVerdict(row: DbRow): SystemOneVerdictRecord {
  return {
    id: Number(row.id),
    timestamp: Number(row.timestamp ?? 0),
    budgetReservedAtMs: nullableNumberColumn(row.budget_reserved_at_ms),
    requestId: nullableTextColumn(row.request_id),
    ladderPairId: nullableTextColumn(row.ladder_pair_id),
    cycleId: nullableTextColumn(row.cycle_id) ?? "",
    poolAddress: String(row.pool_address ?? ""),
    positionId: nullableTextColumn(row.position_id),
    provider: String(row.provider ?? ""),
    model: String(row.model ?? ""),
    contractVersion: String(row.contract_version ?? ""),
    statsSource: nullableTextColumn(row.stats_source),
    feesMeasured: Number(row.fees_measured ?? 0) !== 0,
    fromCache: Number(row.from_cache ?? 0) !== 0,
    cacheAgeMs: nullableNumberColumn(row.cache_age_ms),
    judgmentsJson: nullableTextColumn(row.judgments_json) ?? "",
    failure: nullableTextColumn(row.failure),
    estimatedCostUsd: nullableNumberColumn(row.estimated_cost_usd),
    halveApplied: Number(row.halve_applied ?? 0) !== 0,
    stressScore: nullableNumberColumn(row.stress_score),
    threshold: nullableNumberColumn(row.threshold),
    providerAttempted: Number(row.provider_attempted ?? 0) !== 0,
  };
}

function rowToSystemOneBudgetReservation(row: DbRow): SystemOneBudgetReservationRecord {
  return {
    requestId: String(row.request_id ?? ""),
    reservedAtMs: Number(row.reserved_at_ms ?? 0),
    estimatedCostUsd: nullableNumberColumn(row.estimated_cost_usd),
    loggedAt: Number(row.logged_at ?? 0),
  };
}

/** Required audit text column — NULL/absent becomes "". */
function auditRequiredText(value: SqlValue | undefined): string {
  // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
  return String((value ?? "") as unknown);
}

/** Optional audit text column — falsy (NULL/"") stays null. */
function auditOptionalText(value: SqlValue | undefined): string | null {
  // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
  return value ? String(value as unknown) : null;
}

function rowToAudit(row: DbRow): AuditRecord {
  return {
    id: String(row.id),
    timestamp: Number(row.timestamp ?? 0),
    cycleId: auditRequiredText(row.cycle_id),
    poolAddress: auditRequiredText(row.pool_address),
    action: auditRequiredText(row.action),
    confidence: Number(row.confidence ?? 0),
    reasoning: auditRequiredText(row.reasoning),
    metricsJson: auditOptionalText(row.metrics_json),
    riskResultJson: auditOptionalText(row.risk_result_json),
    executed: Boolean(row.executed),
    paperTrading: Boolean(row.paper_trading),
    txSignature: auditOptionalText(row.tx_signature),
    error: auditOptionalText(row.error),
    ruleIdsJson: auditOptionalText(row.rule_ids_json),
    policyVersion: auditOptionalText(row.policy_version),
    positionId: auditOptionalText(row.position_id),
  };
}

function ttlMs(category: MemoryCategory): number {
  // Storage lifecycle (AX-T): warning writes arrive per gated decision per
  // cycle (~10k/day on a 60s scan), so TTL is the only bound on table growth.
  // Consumers read only recent warnings/patterns, hence the short windows;
  // callers clamp the outcome tail to VEC_MEMORY_MAX_AGE_MS (30d) + row cap.
  switch (category) {
    case "pattern":
      return 30 * 24 * 60 * 60 * 1000;
    case "warning":
      return 7 * 24 * 60 * 60 * 1000;
    case "outcome":
      return 90 * 24 * 60 * 60 * 1000;
    default:
      return 14 * 24 * 60 * 60 * 1000;
  }
}

interface AuditMemoryStore {
  readonly saveAudit: (record: {
    id: string;
    timestamp: number;
    cycleId: string;
    poolAddress: string;
    action: string;
    confidence: number;
    reasoning: string;
    metricsJson: string | null;
    riskResultJson: string | null;
    executed: boolean;
    paperTrading: boolean;
    txSignature: string | null;
    error: string | null;
    ruleIdsJson: string | null;
    policyVersion: string | null;
    positionId: string | null;
  }) => Effect.Effect<void, Error>;
  readonly getRecentAudit: (limit: number) => Effect.Effect<
    ReadonlyArray<{
      id: string;
      timestamp: number;
      cycleId: string;
      poolAddress: string;
      action: string;
      confidence: number;
      reasoning: string;
      metricsJson: string | null;
      riskResultJson: string | null;
      executed: boolean;
      paperTrading: boolean;
      txSignature: string | null;
      error: string | null;
      ruleIdsJson: string | null;
      policyVersion: string | null;
      positionId: string | null;
    }>,
    Error
  >;
  readonly getRecentAuditSummaries: (limit: number) => Effect.Effect<
    ReadonlyArray<{
      timestamp: number;
      cycleId: string;
      poolAddress: string;
      action: string;
      confidence: number;
      reasoning: string;
      executed: boolean;
      paperTrading: boolean;
      error: string | null;
      ruleIdsJson: string | null;
      positionId: string | null;
    }>,
    Error
  >;
  readonly pruneAudit: (olderThanMs: number) => Effect.Effect<number, Error>;
  readonly cacheBlacklist: (
    type: "deployer" | "token",
    values: ReadonlyArray<string>,
  ) => Effect.Effect<void, Error>;
  readonly isBlacklisted: (
    type: "deployer" | "token",
    value: string,
  ) => Effect.Effect<boolean, Error>;
  readonly insertMemory: (entry: {
    content: string;
    category: MemoryCategory;
    poolAddress?: string | undefined;
    outcome?: MemoryEntry["outcome"];
    pnlUsd?: number | undefined;
    confidence?: number | undefined;
  }) => Effect.Effect<void, Error>;
  readonly queryMemory: (
    queryText: string,
    topK: number,
    poolAddress?: string,
  ) => Effect.Effect<ReadonlyArray<MemoryEntry>, Error>;
  readonly hasRecentPoolWarning: (
    poolAddress: string,
    sinceMs: number,
  ) => Effect.Effect<boolean, Error>;
  readonly listRecentWarningPools: (sinceMs: number) => Effect.Effect<ReadonlyArray<string>, Error>;
  readonly pruneMemory: () => Effect.Effect<number, Error>;
  readonly saveSystemOneVerdict?: (record: SystemOneVerdictInput) => Effect.Effect<number, Error>;
  readonly updateSystemOneVerdictConsumption?: (input: {
    readonly verdictId: number;
    readonly halveApplied: boolean;
    readonly stressScore: number | null;
    readonly threshold: number | null;
  }) => Effect.Effect<number, Error>;
  readonly linkSystemOneVerdictsToPosition?: (input: {
    readonly verdictId: number;
    readonly positionId: string;
    readonly ladderPairId?: string | null | undefined;
  }) => Effect.Effect<number, Error>;
  /**
   * Link the latest OK verdict for (cycleId, poolAddress) to a position:
   * updates it when still unlinked, else inserts a linked from_cache
   * consumption copy (a second ENTER on the same pool+cycle — normal +
   * a redeploy — must not steal the first position's row). Returns the
   * linked/inserted verdict id, or null when no OK verdict exists.
   */
  readonly linkSystemOneVerdictsByCyclePool?: (input: {
    readonly cycleId: string;
    readonly poolAddress: string;
    readonly positionId: string;
    readonly ladderPairId?: string | null | undefined;
  }) => Effect.Effect<number | null, Error>;
  /** Stamp observed-event labels for a just-closed position (idempotent). */
  readonly stampSystemOneObservedLabels?: (
    positionId: string,
  ) => Effect.Effect<SystemOneObservedEventLabels | null, Error>;
  readonly pruneSystemOneVerdicts?: (
    olderThanMs: number,
    chunkSize?: number,
  ) => Effect.Effect<number, Error>;
  readonly pruneSystemOneBudgetReservations?: (olderThanMs: number) => Effect.Effect<number, Error>;
  readonly getSystemOneVerdicts?: (
    sinceMs: number,
  ) => Effect.Effect<ReadonlyArray<SystemOneVerdictRecord>, Error>;
  readonly getSystemOneDailyStats?: (
    sinceMs: number,
    filter?: {
      readonly provider?: string | null | undefined;
      readonly model?: string | null | undefined;
    },
  ) => Effect.Effect<{ readonly calls: number; readonly estimatedSpendUsd: number }, Error>;
  readonly saveSystemOneBudgetReservation?: (
    record: SystemOneBudgetReservationInput,
  ) => Effect.Effect<void, Error>;
  readonly deleteSystemOneBudgetReservation?: (requestId: string) => Effect.Effect<void, Error>;
  readonly getSystemOneBudgetReservations?: (
    sinceMs: number,
  ) => Effect.Effect<ReadonlyArray<SystemOneBudgetReservationRecord>, Error>;
}

/** Raw synchronous audit insert (caller owns transaction/error wrapper). */
export function insertAuditRecord(db: Database, record: AuditRecord): void {
  runOne(
    db,
    `INSERT INTO audit (
        id, timestamp, cycle_id, pool_address, action, confidence, reasoning,
        metrics_json, risk_result_json, executed, paper_trading, tx_signature, error,
        rule_ids_json, policy_version, position_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    record.id,
    record.timestamp,
    record.cycleId,
    record.poolAddress,
    record.action,
    record.confidence,
    record.reasoning,
    record.metricsJson,
    record.riskResultJson,
    record.executed ? 1 : 0,
    record.paperTrading ? 1 : 0,
    record.txSignature,
    record.error,
    record.ruleIdsJson,
    record.policyVersion,
    record.positionId,
  );
}

function deleteVecMemoryRowids(
  db: Database,
  rows: ReadonlyArray<{ rowid: number }>,
  keysReady: boolean,
): void {
  db.transaction(() => {
    for (const { rowid } of rows) {
      runOne(db, "DELETE FROM vec_memory WHERE rowid = ?", rowid);
      if (keysReady) runOne(db, "DELETE FROM vec_memory_keys WHERE rowid = ?", rowid);
    }
  })();
}

function pruneExpiredVecMemoryRows(
  db: Database,
  now: number,
  maxAgeCutoff: number,
  keysReady: boolean,
): number {
  let deleted = 0;
  // sqlite-vec doesn't support DELETE with WHERE on virtual tables directly
  // in all versions, so select rowids and delete them in bounded chunks.
  for (let chunk = 0; chunk < VEC_MEMORY_PRUNE_MAX_CHUNKS; chunk += 1) {
    const rows = queryAll<{ rowid: number }>(
      db,
      keysReady
        ? "SELECT rowid FROM vec_memory_keys WHERE expiresAt <= ? OR createdAt <= ? LIMIT ?"
        : "SELECT rowid FROM vec_memory WHERE expiresAt <= ? OR createdAt <= ? LIMIT ?",
      now,
      maxAgeCutoff,
      VEC_MEMORY_PRUNE_CHUNK_SIZE,
    );
    if (rows.length === 0) break;
    deleteVecMemoryRowids(db, rows, keysReady);
    deleted += rows.length;
    if (rows.length < VEC_MEMORY_PRUNE_CHUNK_SIZE) break;
  }
  return deleted;
}

function enforceVecMemoryRowCap(db: Database, keysReady: boolean): number {
  let deleted = 0;
  let totalRows =
    (keysReady
      ? queryOne<{ n: number }>(db, "SELECT COUNT(*) as n FROM vec_memory_keys")
      : queryOne<{ n: number }>(db, "SELECT COUNT(*) as n FROM vec_memory")
    )?.n ?? 0;
  for (
    let chunk = 0;
    chunk < VEC_MEMORY_PRUNE_MAX_CHUNKS && totalRows > VEC_MEMORY_MAX_ROWS;
    chunk += 1
  ) {
    const excess = totalRows - VEC_MEMORY_MAX_ROWS;
    const take = Math.min(VEC_MEMORY_PRUNE_CHUNK_SIZE, excess);
    const rows = queryAll<{ rowid: number }>(
      db,
      keysReady
        ? "SELECT rowid FROM vec_memory_keys ORDER BY createdAt ASC LIMIT ?"
        : "SELECT rowid FROM vec_memory ORDER BY createdAt ASC LIMIT ?",
      take,
    );
    if (rows.length === 0) break;
    deleteVecMemoryRowids(db, rows, keysReady);
    deleted += rows.length;
    totalRows -= rows.length;
  }
  return deleted;
}

function pruneVecMemoryRows(db: Database): number {
  const now = Date.now();
  const maxAgeCutoff = now - VEC_MEMORY_MAX_AGE_MS;
  const keysReady = ensureVecMemoryKeysReady(db);
  return (
    pruneExpiredVecMemoryRows(db, now, maxAgeCutoff, keysReady) +
    enforceVecMemoryRowCap(db, keysReady)
  );
}

export function createAuditMemoryStore(db: Database): AuditMemoryStore {
  return {
    saveAudit: (record) => tryDb(() => insertAuditRecord(db, record)),

    getRecentAudit: (limit) =>
      tryDb(() => {
        const rows = queryAll<DbRow>(
          db,
          "SELECT * FROM audit ORDER BY timestamp DESC LIMIT ?",
          limit,
        );
        return rows.map(rowToAudit);
      }),

    getRecentAuditSummaries: (limit) =>
      tryDb(() => {
        const rows = queryAll<DbRow>(
          db,
          `SELECT timestamp, cycle_id, pool_address, action, confidence, reasoning, executed,
                  paper_trading, error, rule_ids_json, position_id
             FROM audit ORDER BY timestamp DESC LIMIT ?`,
          limit,
        );
        return rows.map((row) => ({
          timestamp: Number(row.timestamp ?? 0),
          cycleId: auditRequiredText(row.cycle_id),
          poolAddress: auditRequiredText(row.pool_address),
          action: auditRequiredText(row.action),
          confidence: Number(row.confidence ?? 0),
          reasoning: auditRequiredText(row.reasoning),
          executed: Boolean(row.executed),
          paperTrading: Boolean(row.paper_trading),
          error: auditOptionalText(row.error),
          ruleIdsJson: auditOptionalText(row.rule_ids_json),
          positionId: auditOptionalText(row.position_id),
        }));
      }),

    pruneAudit: (olderThanMs) =>
      tryDb(() => deleteChunkedByRowid(db, "audit", "timestamp < ?", [olderThanMs])),

    cacheBlacklist: (type, values) =>
      tryDb(() => {
        db.transaction(() => {
          runOne(db, "DELETE FROM blacklists WHERE type = ?", type);
          for (const value of values) {
            runOne(db, "INSERT OR IGNORE INTO blacklists (type, value) VALUES (?, ?)", type, value);
          }
        })();
      }),

    isBlacklisted: (type, value) =>
      tryDb(() => {
        const row = queryOne<DbRow>(
          db,
          "SELECT 1 FROM blacklists WHERE type = ? AND value = ?",
          type,
          value,
        );
        return !!row;
      }),

    insertMemory: (entry) =>
      hasVecMemoryTable(db)
        ? Effect.catch(
            Effect.gen(function* () {
              const id = randomUUID();
              const now = Date.now();
              // Dedupe (AX-T): engine gates re-emit identical warnings
              // every cycle; an unexpired exact duplicate (same category,
              // pool, content) makes the insert a no-op instead of
              // unbounded growth. Aux-column filters are legal outside
              // KNN queries (pruneMemory precedent).
              const duplicate = ensureVecMemoryKeysReady(db)
                ? queryOne<{ found: number }>(
                    db,
                    `SELECT 1 AS found FROM vec_memory_keys
                     WHERE category = ? AND pool_address IS ? AND content = ? AND expiresAt > ?
                     LIMIT 1`,
                    entry.category,
                    entry.poolAddress ?? null,
                    entry.content,
                    now,
                  )
                : queryOne<{ found: number }>(
                    db,
                    `SELECT 1 AS found FROM vec_memory
                     WHERE category = ? AND pool_address IS ? AND content = ? AND expiresAt > ?
                     LIMIT 1`,
                    entry.category,
                    entry.poolAddress ?? null,
                    entry.content,
                    now,
                  );
              if (duplicate != null) return;
              // Category TTL is the baseline; pruneMemory additionally
              // prunes anything older than VEC_MEMORY_MAX_AGE_MS so legacy
              // 60–90d rows can never pin hundreds of MB forever.
              const expiresAt = now + ttlMs(entry.category);
              const embedding = yield* getEmbedding(entry.content);
              yield* Effect.try({
                try: () => {
                  // vec0 auxiliary DOUBLE columns are strictly typed on
                  // insert: the bound value must be exactly SQLITE_FLOAT (or
                  // NULL). Integer-valued JS numbers (e.g. pnlUsd 100,
                  // confidence 1) bind as SQLITE_INTEGER and are rejected by
                  // the strict linux vec0 binary with
                  // "Auxiliary column type mismatch: ... has type FLOAT, but
                  // INTEGER was provided" (sqlite-vec v0.1.9, xUpdate). Wrapping
                  // the DOUBLE aux columns in CAST(? AS REAL) coerces any bound
                  // value to FLOAT; CAST(NULL AS REAL) is NULL, which preserves
                  // the `?? null` fail-open semantics (NULL is always accepted).
                  db.transaction(() => {
                    const rowid = runInsert(
                      db,
                      `INSERT INTO vec_memory (embedding, id, category, content, pool_address, outcome, pnlUsd, confidence, createdAt, expiresAt)
                   VALUES (?, ?, ?, ?, ?, ?, CAST(? AS REAL), CAST(? AS REAL), ?, ?)`,
                      JSON.stringify(embedding),
                      id,
                      entry.category,
                      entry.content,
                      entry.poolAddress ?? null,
                      entry.outcome ?? null,
                      entry.pnlUsd ?? null,
                      entry.confidence ?? null,
                      now,
                      expiresAt,
                    );
                    runOne(
                      db,
                      `INSERT INTO vec_memory_keys (rowid, category, pool_address, content, expiresAt, createdAt)
                       VALUES (?, ?, ?, ?, ?, ?)`,
                      rowid,
                      entry.category,
                      entry.poolAddress ?? null,
                      entry.content,
                      expiresAt,
                      now,
                    );
                  })();
                },
                // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
                catch: (error) => error as Error,
              });
            }),
            (e) =>
              e instanceof Error && isVecMemoryMissingError(e) ? Effect.void : Effect.fail(e),
          )
        : Effect.void,

    queryMemory: (queryText, topK, poolAddress) =>
      hasVecMemoryTable(db)
        ? Effect.catch(
            Effect.gen(function* () {
              const now = Date.now();
              const embedding = yield* getEmbedding(queryText);
              // vec0 (sqlite-vec) forbids ANY auxiliary-column WHERE constraint
              // inside a KNN query: `embedding MATCH ? AND k = ? [ORDER BY
              // distance]` is the only legal shape. `expiresAt` and
              // `pool_address` are both auxiliary columns, so filtering on them
              // in the WHERE raised "An illegal WHERE constraint was provided on
              // a vec0 auxiliary column in a KNN query" on the strict linux vec0
              // binary (v0.1.9 vec0BestIndex: hasAuxConstraint -> error). Those
              // filters are therefore applied in JS after the fetch below.
              // Tradeoff (R1a + expanding window): a single global window of the
              // nearest `topK * 2` neighbours can yield fewer than topK in-scope
              // rows when the nearest neighbours are mostly expired or
              // other-pool, so the window EXPANDS — k doubles each pass and the
              // loop never stops before querying at the configured cap `maxK`
              // (it breaks only after a query, once topK in-scope rows are found
              // or `k >= maxK`). k is monotonically non-decreasing toward maxK,
              // so the widest query always runs: for topK = 3 that is
              // k = 6, 12, 24, 48, 64 — in-scope rows ranked anywhere within
              // maxK are examined (worst case ~log2(maxK/topK) + 1 queries).
              // This restores parity with the old SQL WHERE pre-filter in
              // realistic cases; only genuine corner cases (a table dominated by
              // expired/other-pool rows beyond the maxK nearest neighbours)
              // fail-soft with fewer rows. Recency-blend ranking and ORDER BY
              // distance are preserved exactly.
              const maxK = Math.max(topK * 8, 64);
              let k = topK * 2;
              let candidates: DbRow[] = [];
              for (;;) {
                const rows = yield* Effect.try({
                  try: () =>
                    queryAll<DbRow>(
                      db,
                      `SELECT
                      id, category, content, pool_address, outcome, pnlUsd, confidence, createdAt, expiresAt,
                      distance
                     FROM vec_memory
                     WHERE embedding MATCH ? AND k = ?
                      ORDER BY distance`,
                      JSON.stringify(embedding),
                      k,
                    ),
                  // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
                  catch: (error) => error as Error,
                });
                candidates = rows
                  .filter((row) => Number(row.expiresAt ?? 0) > now)
                  .filter((row) =>
                    poolAddress
                      ? // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
                        String((row.pool_address ?? "") as unknown) === poolAddress
                      : true,
                  );
                if (candidates.length >= topK || k >= maxK) break;
                k = Math.min(k * 2, maxK);
              }

              const RECENCY_HALFLIFE_MS = 30 * 24 * 60 * 60 * 1000;
              const ranked = candidates
                .map((row) => {
                  const rawDistance = row.distance;
                  const distance =
                    rawDistance === undefined || rawDistance === null || Number.isNaN(rawDistance)
                      ? 1
                      : Number(rawDistance);
                  const simScore = 1 - distance;
                  const age = now - Number(row.createdAt ?? 0);
                  const recencyScore = Math.exp(-age / RECENCY_HALFLIFE_MS);
                  const blended = simScore * 0.7 + recencyScore * 0.3;
                  return { row, blended };
                })
                .sort((a, b) => b.blended - a.blended)
                .slice(0, topK);

              // SAFETY: The enclosing statement has validated or constructed the asserted contract before this value is consumed.
              return ranked.map(({ row }) => ({
                id: String(row.id),
                // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
                category: String(row.category) as MemoryCategory,
                // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
                content: String((row.content ?? "") as unknown),
                // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
                poolAddress: row.pool_address ? String(row.pool_address as unknown) : undefined,
                outcome: row.outcome
                  ? // SAFETY: The runtime guard or typed fixture immediately above this assertion establishes the required invariant.
                    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
                    (String(row.outcome as unknown) as MemoryEntry["outcome"])
                  : undefined,
                pnlUsd:
                  row.pnlUsd !== undefined && row.pnlUsd !== null ? Number(row.pnlUsd) : undefined,
                confidence:
                  row.confidence !== undefined && row.confidence !== null
                    ? Number(row.confidence)
                    : undefined,
                createdAt: Number(row.createdAt ?? 0),
                expiresAt: Number(row.expiresAt ?? 0),
              }));
            }),
            (e) =>
              e instanceof Error && isVecMemoryMissingError(e)
                ? Effect.succeed([])
                : Effect.fail(e),
          )
        : Effect.succeed([]),

    // AX-PERF: existence check without embedding/KNN. Aux-column WHERE is
    // legal outside KNN queries (insertMemory precedent). Missing vec
    // table fails open to false, matching the KNN callers' catch-to-[].
    hasRecentPoolWarning: (poolAddress, sinceMs) =>
      hasVecMemoryTable(db)
        ? Effect.catch(
            Effect.try({
              try: () => {
                const row = ensureVecMemoryKeysReady(db)
                  ? queryOne<DbRow>(
                      db,
                      `SELECT 1 AS found FROM vec_memory_keys
                       WHERE category = 'warning' AND pool_address = ? AND createdAt > ?
                       LIMIT 1`,
                      poolAddress,
                      sinceMs,
                    )
                  : queryOne<DbRow>(
                      db,
                      `SELECT 1 AS found FROM vec_memory
                       WHERE category = 'warning' AND pool_address = ? AND createdAt > ?
                       LIMIT 1`,
                      poolAddress,
                      sinceMs,
                    );
                return row != null;
              },
              catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
            }),
            (e) => (isVecMemoryMissingError(e) ? Effect.succeed(false) : Effect.fail(e)),
          )
        : Effect.succeed(false),

    listRecentWarningPools: (sinceMs) =>
      hasVecMemoryTable(db)
        ? Effect.catch(
            Effect.try({
              try: () => {
                const rows = ensureVecMemoryKeysReady(db)
                  ? queryAll<DbRow>(
                      db,
                      `SELECT DISTINCT pool_address AS pool FROM vec_memory_keys
                       WHERE category = 'warning' AND createdAt > ? AND pool_address IS NOT NULL`,
                      sinceMs,
                    )
                  : queryAll<DbRow>(
                      db,
                      `SELECT pool_address AS pool FROM vec_memory
                       WHERE category = 'warning' AND createdAt > ? AND pool_address IS NOT NULL`,
                      sinceMs,
                    );
                return [...new Set(rows.map((row) => String(row.pool)))];
              },
              catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
            }),
            (e) => (isVecMemoryMissingError(e) ? Effect.succeed([]) : Effect.fail(e)),
          )
        : Effect.succeed([]),

    pruneMemory: () =>
      hasVecMemoryTable(db)
        ? Effect.catch(
            tryDb(() => pruneVecMemoryRows(db)),
            (e) => (isVecMemoryMissingError(e) ? Effect.succeed(0) : Effect.fail(e)),
          )
        : Effect.succeed(0),

    saveSystemOneVerdict: (record) =>
      Effect.try({
        try: () => {
          // SAFETY: bun:sqlite run returns {lastInsertRowid} at runtime; named helper shape.
          const result = (
            db.run as (
              sql: string,
              ...params: unknown[]
            ) => {
              lastInsertRowid: number | bigint;
            }
          )(
            `INSERT INTO systemone_verdicts (
                   timestamp, budget_reserved_at_ms, request_id, cycle_id, pool_address,
                   position_id, ladder_pair_id, provider, model, contract_version,
                   stats_source, fees_measured, from_cache, cache_age_ms, judgments_json, failure,
                   estimated_cost_usd, halve_applied, stress_score, threshold, provider_attempted
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            record.timestamp,
            record.budgetReservedAtMs ?? null,
            record.requestId ?? null,
            record.cycleId,
            record.poolAddress,
            record.positionId,
            record.ladderPairId ?? null,
            record.provider,
            record.model,
            record.contractVersion,
            record.statsSource,
            record.feesMeasured ? 1 : 0,
            record.fromCache ? 1 : 0,
            record.cacheAgeMs,
            record.judgmentsJson,
            record.failure,
            record.estimatedCostUsd,
            record.halveApplied ? 1 : 0,
            record.stressScore,
            record.threshold,
            record.providerAttempted === false ? 0 : 1,
          );
          return Number(result.lastInsertRowid);
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    updateSystemOneVerdictConsumption: (input) =>
      Effect.try({
        try: () => {
          return runOne(
            db,
            `UPDATE systemone_verdicts
                 SET halve_applied = ?, stress_score = ?, threshold = ?
                 WHERE id = ?`,
            input.halveApplied ? 1 : 0,
            input.stressScore,
            input.threshold,
            input.verdictId,
          );
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    linkSystemOneVerdictsToPosition: (input) =>
      Effect.gen(function* () {
        const linked = yield* Effect.try({
          try: () =>
            runOne(
              db,
              `UPDATE systemone_verdicts
                 SET position_id = ?, ladder_pair_id = COALESCE(?, ladder_pair_id)
                 WHERE id = ? AND position_id IS NULL`,
              input.positionId,
              input.ladderPairId ?? null,
              input.verdictId,
            ),
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        });
        // A delayed link may land after the position already closed; stamp
        // observed labels now (no-op while open, idempotent when stamped).
        yield* Effect.promise(() => stampSystemOneObservedLabelsForPosition(db, input.positionId));
        return linked;
      }),

    // oxlint-disable-next-line complexity -- three-step link (already-linked / unlinked / consumption copy).
    linkSystemOneVerdictsByCyclePool: (input) =>
      Effect.gen(function* () {
        // oxlint-disable-next-line complexity -- three-step link (already-linked / unlinked / consumption copy).
        const linkedId = yield* Effect.try({
          // oxlint-disable-next-line complexity -- three-step link (already-linked / unlinked / consumption copy).
          try: () => {
            const already = queryOne<{ id: number }>(
              db,
              `SELECT id FROM systemone_verdicts WHERE position_id = ? ORDER BY id DESC LIMIT 1`,
              input.positionId,
            );
            if (already !== null) {
              return Number(already.id);
            }
            const unlinked = queryOne<{ id: number }>(
              db,
              `SELECT id FROM systemone_verdicts
             WHERE cycle_id = ? AND pool_address = ? AND position_id IS NULL AND failure IS NULL
             ORDER BY id DESC LIMIT 1`,
              input.cycleId,
              input.poolAddress,
            );
            if (unlinked !== null) {
              runOne(
                db,
                `UPDATE systemone_verdicts
               SET position_id = ?, ladder_pair_id = COALESCE(?, ladder_pair_id)
               WHERE id = ?`,
                input.positionId,
                input.ladderPairId ?? null,
                Number(unlinked.id),
              );
              return Number(unlinked.id);
            }
            const source = queryOne<DbRow>(
              db,
              `SELECT * FROM systemone_verdicts
             WHERE cycle_id = ? AND pool_address = ? AND failure IS NULL
             ORDER BY id DESC LIMIT 1`,
              input.cycleId,
              input.poolAddress,
            );
            if (source === null) return null;
            const columnNames = new Set(
              queryAll<{ name: string }>(db, `PRAGMA table_info(systemone_verdicts)`).map(
                (row) => row.name,
              ),
            );
            const hasObserved = columnNames.has("observed_labels_at");
            const nowMs = Date.now();
            const cacheAgeMs = Math.max(0, nowMs - Number(source.timestamp ?? nowMs));
            // SAFETY: bun:sqlite run returns {lastInsertRowid} at runtime; named helper shape.
            const result = (
              db.run as (sql: string, ...params: unknown[]) => { lastInsertRowid: number | bigint }
            )(
              hasObserved
                ? `INSERT INTO systemone_verdicts (
                   timestamp, budget_reserved_at_ms, request_id, cycle_id, pool_address,
                   position_id, ladder_pair_id, provider, model, contract_version,
                   stats_source, fees_measured, from_cache, cache_age_ms, judgments_json, failure,
                   estimated_cost_usd, halve_applied, stress_score, threshold, provider_attempted,
                   observed_drain_risk, observed_wash_manipulation, observed_spike_exhaustion,
                   observed_labels_at, observed_labels_source
                 ) VALUES (?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL, NULL, 0, ?, ?, ?, ?, ?, ?, ?, ?)`
                : `INSERT INTO systemone_verdicts (
                   timestamp, budget_reserved_at_ms, request_id, cycle_id, pool_address,
                   position_id, ladder_pair_id, provider, model, contract_version,
                   stats_source, fees_measured, from_cache, cache_age_ms, judgments_json, failure,
                   estimated_cost_usd, halve_applied, stress_score, threshold, provider_attempted
                 ) VALUES (?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL, NULL, 0, ?, ?, ?, ?)`,
              nowMs,
              source.cycle_id ?? input.cycleId,
              source.pool_address ?? input.poolAddress,
              input.positionId,
              input.ladderPairId ?? source.ladder_pair_id ?? null,
              source.provider ?? "",
              source.model ?? "",
              source.contract_version ?? "",
              source.stats_source ?? null,
              source.fees_measured ?? 0,
              cacheAgeMs,
              source.judgments_json ?? null,
              source.stress_score ?? null,
              source.threshold ?? null,
              source.provider_attempted ?? 1,
              ...(hasObserved
                ? [
                    source.observed_drain_risk ?? null,
                    source.observed_wash_manipulation ?? null,
                    source.observed_spike_exhaustion ?? null,
                    source.observed_labels_at ?? null,
                    source.observed_labels_source ?? null,
                  ]
                : []),
            );
            const insertedId = Number(result.lastInsertRowid);
            return insertedId;
          },
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        });
        if (linkedId !== null) {
          yield* Effect.promise(() =>
            stampSystemOneObservedLabelsForPosition(db, input.positionId),
          );
        }
        return linkedId;
      }),

    stampSystemOneObservedLabels: (positionId) =>
      Effect.promise(() => stampSystemOneObservedLabelsForPosition(db, positionId)),

    pruneSystemOneVerdicts: (olderThanMs, chunkSize) =>
      Effect.try({
        try: () => {
          const limit = Number.isFinite(chunkSize)
            ? Math.max(1, Math.floor(chunkSize ?? 5000))
            : 5000;
          let total = 0;
          while (true) {
            const changes = runOne(
              db,
              `DELETE FROM systemone_verdicts
                   WHERE id IN (
                     SELECT id FROM systemone_verdicts
                     WHERE timestamp < ?
                     ORDER BY id ASC
                     LIMIT ?
                   )`,
              olderThanMs,
              limit,
            );
            total += changes;
            if (changes < limit) break;
          }
          return total;
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    // Reservations are needed only for restart hydration of the current
    // day/hour; prune them with the verdict retention cutoff so the
    // pre-dispatch ledger cannot grow forever.
    pruneSystemOneBudgetReservations: (olderThanMs) =>
      Effect.try({
        try: () =>
          runOne(
            db,
            `DELETE FROM systemone_budget_reservations WHERE reserved_at_ms < ?`,
            olderThanMs,
          ),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    getSystemOneVerdicts: (sinceMs) =>
      Effect.try({
        try: () => {
          const rows = queryAll<DbRow>(
            db,
            `SELECT * FROM systemone_verdicts
                 WHERE timestamp >= ?
                 ORDER BY timestamp ASC, id ASC`,
            sinceMs,
          );
          return rows.map(rowToSystemOneVerdict);
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    getSystemOneDailyStats: (sinceMs, filter) =>
      Effect.try({
        // oxlint-disable-next-line complexity -- optional provider/model attribution clauses over one stats query.
        try: () => {
          const filterProvider = (filter?.provider ?? "").trim().toLowerCase();
          const filterModel = (filter?.model ?? "").trim().toLowerCase();
          const reservationParams: Array<number | string> = [sinceMs];
          const reservationClauses: Array<string> = [];
          const verdictParams: Array<number | string> = [sinceMs];
          const verdictClauses: Array<string> = [];
          if (filterProvider !== "") {
            reservationClauses.push("LOWER(fv.provider) = ?");
            reservationParams.push(filterProvider);
            verdictClauses.push("LOWER(provider) = ?");
            verdictParams.push(filterProvider);
          }
          if (filterModel !== "") {
            reservationClauses.push("LOWER(fv.model) = ?");
            reservationParams.push(filterModel);
            verdictClauses.push("LOWER(model) = ?");
            verdictParams.push(filterModel);
          }
          // Reservations store no provider/model: attribute via a verdict row
          // sharing the request id (orphans are excluded under a filter).
          const reservationAttribution =
            reservationClauses.length === 0
              ? ""
              : ` AND EXISTS (
                   SELECT 1 FROM systemone_verdicts fv
                   WHERE fv.request_id = r.request_id AND ${reservationClauses.join(" AND ")}
                 )`;
          const verdictAttribution =
            verdictClauses.length === 0 ? "" : ` AND ${verdictClauses.join(" AND ")}`;
          const row = queryOne<{ calls: number | null; spend: number | null }>(
            db,
            `WITH reservations AS (
                   SELECT r.request_id AS rid, r.estimated_cost_usd AS cost
                   FROM systemone_budget_reservations r
                   WHERE r.reserved_at_ms >= ?${reservationAttribution}
                 ),
                 verdicts AS (
                   SELECT COALESCE(request_id, 'verdict:' || id) AS rid,
                          estimated_cost_usd AS cost
                   FROM systemone_verdicts
                   WHERE COALESCE(budget_reserved_at_ms, timestamp) >= ?
                     AND from_cache = 0 AND provider_attempted = 1${verdictAttribution}
                     AND (
                       request_id IS NULL
                       OR request_id NOT IN (SELECT rid FROM reservations)
                     )
                 )
                 SELECT COUNT(DISTINCT rid) AS calls, COALESCE(SUM(cost), 0) AS spend
                 FROM (
                   SELECT * FROM reservations
                   UNION ALL
                   SELECT * FROM verdicts
                 )`,
            ...reservationParams,
            ...verdictParams,
          );
          return {
            calls: Number(row?.calls ?? 0),
            estimatedSpendUsd: Number(row?.spend ?? 0),
          };
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    saveSystemOneBudgetReservation: (record) =>
      Effect.try({
        try: () => {
          runOne(
            db,
            `INSERT INTO systemone_budget_reservations (
                   request_id, reserved_at_ms, estimated_cost_usd, logged_at
                 ) VALUES (?, ?, ?, ?)
                 ON CONFLICT(request_id) DO NOTHING`,
            record.requestId,
            record.reservedAtMs,
            record.estimatedCostUsd,
            record.loggedAt,
          );
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    deleteSystemOneBudgetReservation: (requestId) =>
      Effect.try({
        try: () => {
          runOne(db, `DELETE FROM systemone_budget_reservations WHERE request_id = ?`, requestId);
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    getSystemOneBudgetReservations: (sinceMs) =>
      Effect.try({
        try: () => {
          const rows = queryAll<DbRow>(
            db,
            `SELECT * FROM systemone_budget_reservations
                 WHERE reserved_at_ms >= ?
                 ORDER BY reserved_at_ms ASC, request_id ASC`,
            sinceMs,
          );
          return rows.map(rowToSystemOneBudgetReservation);
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),
  };
}
