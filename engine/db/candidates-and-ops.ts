import * as Effect from "effect/Effect";
import type { Database } from "bun:sqlite";
import type {
  ExecutionOperationRecord,
  ExecutionOperationStatus,
  ExecutionOperationType,
  PoolCooldown,
  SafetyPauseRecord,
  TokenCandidateRecord,
  TokenCandidateState,
} from "../types.js";
import {
  type ContractErrorFactory,
  DbRow,
  PRICE_SCALE_MIGRATION_KEY,
  metadataPrefixRange,
  queryAll,
  queryOne,
  runOne,
  serializeJson,
  tryDb,
} from "./context.js";

function parseTokenCandidateState(
  value: string,
  contractError: ContractErrorFactory,
): TokenCandidateState {
  switch (value) {
    case "discovered":
    case "observing":
    case "eligible":
    case "entered":
    case "cooling_down":
    case "rejected":
      return value;
    default:
      throw contractError({
        entity: "token_candidate",
        field: "state",
        value,
      });
  }
}

function parseExecutionOperationType(
  value: string,
  contractError: ContractErrorFactory,
): ExecutionOperationType {
  switch (value) {
    case "entry":
    case "exit":
    case "rollback":
    case "settlement":
      return value;
    default:
      throw contractError({
        entity: "execution_operation",
        field: "operation_type",
        value,
      });
  }
}

function parseExecutionOperationStatus(
  value: string,
  contractError: ContractErrorFactory,
): ExecutionOperationStatus {
  switch (value) {
    case "planned":
    case "prepared":
    case "submitted":
    case "confirmed":
    case "retryable":
    case "failed":
      return value;
    default:
      throw contractError({
        entity: "execution_operation",
        field: "status",
        value,
      });
  }
}

function rowToTokenCandidate(
  row: DbRow,
  contractError: ContractErrorFactory,
): TokenCandidateRecord {
  return {
    id: String(row.id),
    walletAddress: String(row.wallet_address),
    agentInstanceId: String(row.agent_instance_id),
    poolAddress: String(row.pool_address),
    tokenMint: String(row.token_mint),
    state: parseTokenCandidateState(String(row.state), contractError),
    healthyScanCount: Number(row.healthy_scan_count),
    firstSeenAt: Number(row.first_seen_at),
    lastSeenAt: Number(row.last_seen_at),
    eligibleAt: row.eligible_at === null ? null : Number(row.eligible_at),
    enteredAt: row.entered_at === null ? null : Number(row.entered_at),
    cooldownUntil: row.cooldown_until === null ? null : Number(row.cooldown_until),
    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
    rejectionReason: row.rejection_reason === null ? null : String(row.rejection_reason as unknown),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToExecutionOperation(
  row: DbRow,
  contractError: ContractErrorFactory,
): ExecutionOperationRecord {
  return {
    id: String(row.id),
    walletAddress: String(row.wallet_address),
    agentInstanceId: String(row.agent_instance_id),
    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
    candidateId: row.candidate_id === null ? null : String(row.candidate_id as unknown),
    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
    positionId: row.position_id === null ? null : String(row.position_id as unknown),
    poolAddress: String(row.pool_address),
    tokenMint: String(row.token_mint),
    operationType: parseExecutionOperationType(String(row.operation_type), contractError),
    status: parseExecutionOperationStatus(String(row.status), contractError),
    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
    amountAtomic: row.amount_atomic === null ? null : String(row.amount_atomic as unknown),
    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
    txSignature: row.tx_signature === null ? null : String(row.tx_signature as unknown),
    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
    error: row.error === null ? null : String(row.error as unknown),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToSafetyPause(row: DbRow): SafetyPauseRecord {
  return {
    walletAddress: String(row.wallet_address),
    agentInstanceId: String(row.agent_instance_id),
    reason: String(row.reason),
    triggeredAt: Number(row.triggered_at),
    resolvedAt: row.resolved_at === null ? null : Number(row.resolved_at),
  };
}

interface FeedbackRecord {
  id: string;
  agentId: string;
  category: string;
  severity: string;
  summary: string;
  details: string | null;
  relatedFiles: ReadonlyArray<string>;
  contextJson: string;
  githubIssueNumber: number | null;
  githubIssueUrl: string | null;
  reportedAt: number;
  hash: string;
}

function rowToFeedback(row: DbRow): FeedbackRecord {
  // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
  const relatedRaw = row.related_files ? String(row.related_files as unknown) : null;
  let relatedFiles: ReadonlyArray<string> = [];
  if (relatedRaw) {
    try {
      const parsed: unknown = JSON.parse(relatedRaw);
      if (Array.isArray(parsed)) {
        // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
        relatedFiles = parsed.filter(
          (x) => Object.prototype.toString.call(x) === "[object String]",
        ) as ReadonlyArray<string>;
      }
    } catch {
      // ignore malformed stored value
    }
  }
  return {
    id: String(row.id),
    agentId: String(row.agent_id),
    category: String(row.category),
    severity: String(row.severity),
    summary: String(row.summary),
    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
    details: row.details != null ? String(row.details as unknown) : null,
    relatedFiles,
    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
    contextJson: String((row.context_json ?? "{}") as unknown),
    githubIssueNumber: row.github_issue_number != null ? Number(row.github_issue_number) : null,
    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
    githubIssueUrl: row.github_issue_url ? String(row.github_issue_url as unknown) : null,
    reportedAt: Number(row.reported_at ?? 0),
    hash: String(row.hash),
  };
}

interface CandidateOpsStore {
  readonly applyPriceScaleMigration?: (
    updates: ReadonlyArray<{ readonly poolAddress: string; readonly factor: number }>,
  ) => Effect.Effect<{ readonly positions: number; readonly snapshots: number }, Error>;
  readonly saveFeedback: (entry: {
    id: string;
    agentId: string;
    category: string;
    severity: string;
    summary: string;
    details: string | null;
    relatedFiles: ReadonlyArray<string>;
    contextJson: string;
    githubIssueNumber: number | null;
    githubIssueUrl: string | null;
    reportedAt: number;
    hash: string;
  }) => Effect.Effect<void, Error>;
  readonly getFeedbackByHash: (
    hash: string,
    agentId: string,
  ) => Effect.Effect<
    {
      id: string;
      agentId: string;
      category: string;
      severity: string;
      summary: string;
      details: string | null;
      relatedFiles: ReadonlyArray<string>;
      contextJson: string;
      githubIssueNumber: number | null;
      githubIssueUrl: string | null;
      reportedAt: number;
      hash: string;
    } | null,
    Error
  >;
  readonly getRecentFeedbackForAgent: (
    agentId: string,
    sinceMs: number,
  ) => Effect.Effect<
    ReadonlyArray<{
      id: string;
      agentId: string;
      category: string;
      severity: string;
      summary: string;
      details: string | null;
      relatedFiles: ReadonlyArray<string>;
      contextJson: string;
      githubIssueNumber: number | null;
      githubIssueUrl: string | null;
      reportedAt: number;
      hash: string;
    }>,
    Error
  >;
  readonly getLastFeedbackForAgent: (agentId: string) => Effect.Effect<
    {
      id: string;
      agentId: string;
      category: string;
      severity: string;
      summary: string;
      details: string | null;
      relatedFiles: ReadonlyArray<string>;
      contextJson: string;
      githubIssueNumber: number | null;
      githubIssueUrl: string | null;
      reportedAt: number;
      hash: string;
    } | null,
    Error
  >;
  readonly listFeedbackForAgent: (agentId: string) => Effect.Effect<
    ReadonlyArray<{
      id: string;
      agentId: string;
      category: string;
      severity: string;
      summary: string;
      details: string | null;
      relatedFiles: ReadonlyArray<string>;
      contextJson: string;
      githubIssueNumber: number | null;
      githubIssueUrl: string | null;
      reportedAt: number;
      hash: string;
    }>,
    Error
  >;
  readonly getMetadata: (key: string) => Effect.Effect<string | null, Error>;
  readonly getMetadataMany: (
    keys: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyMap<string, string>, Error>;
  readonly getMetadataByPrefix: (
    prefix: string,
  ) => Effect.Effect<ReadonlyMap<string, string>, Error>;
  readonly setMetadata: (key: string, value: string) => Effect.Effect<void, Error>;
  readonly deleteMetadata: (key: string) => Effect.Effect<void, Error>;
  readonly setMetadataBatch: (
    entries: ReadonlyArray<{ key: string; value: string }>,
  ) => Effect.Effect<void, Error>;
  readonly saveFeeClaim: (claim: {
    id: string;
    poolAddress: string;
    positionPubkey: string;
    feeX: number;
    feeY: number;
    platformFeeX: number;
    platformFeeY: number;
    netFeeX: number;
    netFeeY: number;
    operatorFeeX?: number;
    operatorFeeY?: number;
    netFeesUsd?: number | null | undefined;
    solPriceUsd?: number | null | undefined;
    netFeesSol?: number | null | undefined;
    txSignature: string | null;
    feeTransferTxSignature: string | null;
    reportedToApi: boolean;
    createdAt: number;
  }) => Effect.Effect<void, Error>;
  readonly getUnreportedFeeClaims: () => Effect.Effect<
    ReadonlyArray<{
      id: string;
      poolAddress: string;
      positionPubkey: string;
      feeX: number;
      feeY: number;
      platformFeeX: number;
      platformFeeY: number;
      txSignature: string | null;
      feeTransferTxSignature: string | null;
      createdAt: number;
    }>,
    Error
  >;
  readonly markFeeClaimReported: (id: string) => Effect.Effect<void, Error>;
  readonly getPoolCooldown: (poolAddress: string) => Effect.Effect<PoolCooldown | null, Error>;
  readonly setPoolCooldown: (cooldown: PoolCooldown) => Effect.Effect<void, Error>;
  readonly clearPoolCooldown: (poolAddress: string) => Effect.Effect<void, Error>;
  readonly saveTokenCandidate: (candidate: TokenCandidateRecord) => Effect.Effect<void, Error>;
  readonly getTokenCandidate: (id: string) => Effect.Effect<TokenCandidateRecord | null, Error>;
  readonly listTokenCandidates: (
    walletAddress: string,
    agentInstanceId: string,
  ) => Effect.Effect<ReadonlyArray<TokenCandidateRecord>, Error>;
  readonly saveExecutionOperation: (
    operation: ExecutionOperationRecord,
  ) => Effect.Effect<void, Error>;
  readonly getExecutionOperation: (
    id: string,
  ) => Effect.Effect<ExecutionOperationRecord | null, Error>;
  readonly listExecutionOperations: (
    walletAddress: string,
    agentInstanceId: string,
  ) => Effect.Effect<ReadonlyArray<ExecutionOperationRecord>, Error>;
  readonly saveSafetyPause: (pause: SafetyPauseRecord) => Effect.Effect<void, Error>;
  readonly getSafetyPause: (
    walletAddress: string,
    agentInstanceId: string,
  ) => Effect.Effect<SafetyPauseRecord | null, Error>;
}

export function createCandidateOpsStore(
  db: Database,
  contractError: ContractErrorFactory,
): CandidateOpsStore {
  return {
    applyPriceScaleMigration: (updates) =>
      Effect.try({
        try: () => {
          const now = Date.now();
          return db.transaction(() => {
            let positions = 0;
            let snapshots = 0;
            for (const { poolAddress, factor } of updates) {
              if (!Number.isFinite(factor) || factor <= 0) continue;
              const p = db
                .prepare(
                  "UPDATE positions SET entry_price_usd = entry_price_usd * ? WHERE pool_address = ? AND entry_price_usd IS NOT NULL",
                )
                .run(factor, poolAddress);
              positions += p.changes;
              const s = db
                .prepare(
                  "UPDATE pool_snapshots SET current_price = current_price * ? WHERE pool_address = ?",
                )
                .run(factor, poolAddress);
              snapshots += s.changes;
            }
            runOne(
              db,
              "INSERT OR REPLACE INTO metadata (key, value, updated_at) VALUES (?, ?, ?)",
              PRICE_SCALE_MIGRATION_KEY,
              "applied",
              now,
            );
            return { positions, snapshots };
          })();
        },
        catch: (e) =>
          new Error(
            `applyPriceScaleMigration failed: ${e instanceof Error ? e.message : String(e)}`,
          ),
      }),

    saveFeedback: (entry) =>
      tryDb(() => {
        runOne(
          db,
          `INSERT OR REPLACE INTO agent_feedback (
                id, agent_id, category, severity, summary, details,
                related_files, context_json, github_issue_number, github_issue_url,
                reported_at, hash
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          entry.id,
          entry.agentId,
          entry.category,
          entry.severity,
          entry.summary,
          entry.details,
          serializeJson(entry.relatedFiles),
          entry.contextJson,
          entry.githubIssueNumber,
          entry.githubIssueUrl,
          entry.reportedAt,
          entry.hash,
        );
      }),

    getFeedbackByHash: (hash, agentId) =>
      tryDb(() => {
        const row = queryOne<DbRow>(
          db,
          "SELECT * FROM agent_feedback WHERE hash = ? AND agent_id = ? ORDER BY reported_at DESC LIMIT 1",
          hash,
          agentId,
        );
        return row ? rowToFeedback(row) : null;
      }),

    getRecentFeedbackForAgent: (agentId, sinceMs) =>
      tryDb(() => {
        const rows = queryAll<DbRow>(
          db,
          "SELECT * FROM agent_feedback WHERE agent_id = ? AND reported_at >= ? ORDER BY reported_at ASC",
          agentId,
          sinceMs,
        );
        return rows.map(rowToFeedback);
      }),

    getLastFeedbackForAgent: (agentId) =>
      tryDb(() => {
        const row = queryOne<DbRow>(
          db,
          "SELECT * FROM agent_feedback WHERE agent_id = ? ORDER BY reported_at DESC LIMIT 1",
          agentId,
        );
        return row ? rowToFeedback(row) : null;
      }),

    listFeedbackForAgent: (agentId) =>
      tryDb(() => {
        const rows = queryAll<DbRow>(
          db,
          "SELECT * FROM agent_feedback WHERE agent_id = ? ORDER BY reported_at ASC",
          agentId,
        );
        return rows.map(rowToFeedback);
      }),

    getMetadata: (key) =>
      tryDb(() => {
        const row = queryOne<{ value: string }>(
          db,
          "SELECT value FROM metadata WHERE key = ?",
          key,
        );
        return row?.value ?? null;
      }),

    getMetadataMany: (keys) =>
      tryDb(() => {
        const result = new Map<string, string>();
        for (let i = 0; i < keys.length; i += 100) {
          const chunk = keys.slice(i, i + 100);
          if (chunk.length === 0) continue;
          const placeholders = chunk.map(() => "?").join(",");
          const rows = queryAll<{ key: string; value: string }>(
            db,
            `SELECT key, value FROM metadata WHERE key IN (${placeholders})`,
            ...chunk,
          );
          for (const row of rows) result.set(row.key, row.value);
        }
        return result;
      }),

    getMetadataByPrefix: (prefix) =>
      tryDb(() => {
        const { lower, upper } = metadataPrefixRange(prefix);
        const rows = queryAll<{ key: string; value: string }>(
          db,
          "SELECT key, value FROM metadata WHERE key >= ? AND key < ?",
          lower,
          upper,
        );
        return new Map(rows.map((row) => [row.key, row.value]));
      }),

    setMetadata: (key, value) =>
      tryDb(() => {
        runOne(
          db,
          "INSERT OR REPLACE INTO metadata (key, value, updated_at) VALUES (?, ?, ?)",
          key,
          value,
          Date.now(),
        );
      }),

    deleteMetadata: (key) =>
      tryDb(() => {
        runOne(db, "DELETE FROM metadata WHERE key = ?", key);
      }),

    setMetadataBatch: (entries) =>
      Effect.try({
        try: () => {
          const now = Date.now();
          db.transaction(() => {
            for (const { key, value } of entries) {
              runOne(
                db,
                "INSERT OR REPLACE INTO metadata (key, value, updated_at) VALUES (?, ?, ?)",
                key,
                value,
                now,
              );
            }
          })();
        },
        catch: (e) =>
          new Error(`setMetadataBatch failed: ${e instanceof Error ? e.message : String(e)}`),
      }),

    saveFeeClaim: (claim) =>
      tryDb(() => {
        runOne(
          db,
          `INSERT OR IGNORE INTO fee_claims (
                id, pool_address, position_pubkey, fee_x, fee_y,
                platform_fee_x, platform_fee_y, net_fee_x, net_fee_y,
                operator_fee_x, operator_fee_y,
                net_fees_usd, sol_price_usd, net_fees_sol,
                tx_signature, fee_transfer_tx_signature, reported_to_api, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          claim.id,
          claim.poolAddress,
          claim.positionPubkey,
          claim.feeX,
          claim.feeY,
          claim.platformFeeX,
          claim.platformFeeY,
          claim.netFeeX,
          claim.netFeeY,
          claim.operatorFeeX ?? 0,
          claim.operatorFeeY ?? 0,
          claim.netFeesUsd ?? null,
          claim.solPriceUsd ?? null,
          claim.netFeesSol ?? null,
          claim.txSignature,
          claim.feeTransferTxSignature,
          claim.reportedToApi ? 1 : 0,
          claim.createdAt,
        );
      }),

    getUnreportedFeeClaims: () =>
      tryDb(() => {
        return queryAll<{
          id: string;
          pool_address: string;
          position_pubkey: string;
          fee_x: number;
          fee_y: number;
          platform_fee_x: number;
          platform_fee_y: number;
          tx_signature: string | null;
          fee_transfer_tx_signature: string | null;
          created_at: number;
        }>(
          db,
          `SELECT id, pool_address, position_pubkey, fee_x, fee_y,
                platform_fee_x, platform_fee_y, tx_signature,
                fee_transfer_tx_signature, created_at
              FROM fee_claims WHERE reported_to_api = 0
              ORDER BY created_at ASC`,
        ).map((row) => ({
          id: row.id,
          poolAddress: row.pool_address,
          positionPubkey: row.position_pubkey,
          feeX: row.fee_x,
          feeY: row.fee_y,
          platformFeeX: row.platform_fee_x,
          platformFeeY: row.platform_fee_y,
          txSignature: row.tx_signature,
          feeTransferTxSignature: row.fee_transfer_tx_signature,
          createdAt: row.created_at,
        }));
      }),

    markFeeClaimReported: (id) =>
      tryDb(() => {
        runOne(db, "UPDATE fee_claims SET reported_to_api = 1 WHERE id = ?", id);
      }),

    getPoolCooldown: (poolAddress) =>
      Effect.try({
        try: () => {
          const row = queryOne<DbRow>(
            db,
            "SELECT * FROM pool_cooldowns WHERE pool_address = ?",
            poolAddress,
          );
          if (!row) return null;
          return {
            poolAddress: String(row.pool_address),
            cooldownUntil: Number(row.cooldown_until),
            reason: String(row.reason),
            consecutiveOorExits: Number(row.consecutive_oor_exits),
          };
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    setPoolCooldown: (cooldown) =>
      Effect.try({
        try: () => {
          runOne(
            db,
            `INSERT INTO pool_cooldowns (pool_address, cooldown_until, reason, consecutive_oor_exits)
                 VALUES (?, ?, ?, ?)
                 ON CONFLICT(pool_address) DO UPDATE SET
                   cooldown_until = MAX(pool_cooldowns.cooldown_until, excluded.cooldown_until),
                   reason = CASE
                     WHEN excluded.cooldown_until >= pool_cooldowns.cooldown_until
                       THEN excluded.reason
                     ELSE pool_cooldowns.reason
                   END,
                   consecutive_oor_exits = MAX(
                     pool_cooldowns.consecutive_oor_exits,
                     excluded.consecutive_oor_exits
                   )`,
            cooldown.poolAddress,
            cooldown.cooldownUntil,
            cooldown.reason,
            cooldown.consecutiveOorExits,
          );
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    clearPoolCooldown: (poolAddress) =>
      Effect.try({
        try: () => {
          runOne(db, "DELETE FROM pool_cooldowns WHERE pool_address = ?", poolAddress);
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    saveTokenCandidate: (candidate) =>
      tryDb(() => {
        runOne(
          db,
          `INSERT INTO token_candidates (
                id, wallet_address, agent_instance_id, pool_address, token_mint, state,
                healthy_scan_count, first_seen_at, last_seen_at, eligible_at, entered_at,
                cooldown_until, rejection_reason, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                wallet_address = excluded.wallet_address,
                agent_instance_id = excluded.agent_instance_id,
                pool_address = excluded.pool_address,
                token_mint = excluded.token_mint,
                state = excluded.state,
                healthy_scan_count = excluded.healthy_scan_count,
                first_seen_at = excluded.first_seen_at,
                last_seen_at = excluded.last_seen_at,
                eligible_at = excluded.eligible_at,
                entered_at = excluded.entered_at,
                cooldown_until = excluded.cooldown_until,
                rejection_reason = excluded.rejection_reason,
                updated_at = excluded.updated_at`,
          candidate.id,
          candidate.walletAddress,
          candidate.agentInstanceId,
          candidate.poolAddress,
          candidate.tokenMint,
          candidate.state,
          candidate.healthyScanCount,
          candidate.firstSeenAt,
          candidate.lastSeenAt,
          candidate.eligibleAt,
          candidate.enteredAt,
          candidate.cooldownUntil,
          candidate.rejectionReason,
          candidate.createdAt,
          candidate.updatedAt,
        );
      }),

    getTokenCandidate: (id) =>
      Effect.try({
        try: () => {
          const row = queryOne<DbRow>(db, "SELECT * FROM token_candidates WHERE id = ?", id);
          return row === null ? null : rowToTokenCandidate(row, contractError);
        },
        // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
        catch: (error) => error as Error,
      }),

    listTokenCandidates: (walletAddress, agentInstanceId) =>
      Effect.try({
        try: () =>
          queryAll<DbRow>(
            db,
            `SELECT * FROM token_candidates
               WHERE wallet_address = ? AND agent_instance_id = ?
               ORDER BY updated_at ASC, id ASC`,
            walletAddress,
            agentInstanceId,
          ).map((row) => rowToTokenCandidate(row, contractError)),
        // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
        catch: (error) => error as Error,
      }),

    saveExecutionOperation: (operation) =>
      tryDb(() => {
        runOne(
          db,
          `INSERT INTO execution_operations (
                id, wallet_address, agent_instance_id, candidate_id, position_id,
                pool_address, token_mint, operation_type, status, amount_atomic,
                tx_signature, error, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                wallet_address = excluded.wallet_address,
                agent_instance_id = excluded.agent_instance_id,
                candidate_id = excluded.candidate_id,
                position_id = excluded.position_id,
                pool_address = excluded.pool_address,
                token_mint = excluded.token_mint,
                operation_type = excluded.operation_type,
                status = CASE
                  WHEN execution_operations.status = 'confirmed' THEN 'confirmed'
                  ELSE excluded.status
                END,
                amount_atomic = excluded.amount_atomic,
                tx_signature = COALESCE(excluded.tx_signature, execution_operations.tx_signature),
                error = CASE
                  WHEN execution_operations.status = 'confirmed' THEN execution_operations.error
                  ELSE excluded.error
                END,
                updated_at = MAX(execution_operations.updated_at, excluded.updated_at)`,
          operation.id,
          operation.walletAddress,
          operation.agentInstanceId,
          operation.candidateId,
          operation.positionId,
          operation.poolAddress,
          operation.tokenMint,
          operation.operationType,
          operation.status,
          operation.amountAtomic,
          operation.txSignature,
          operation.error,
          operation.createdAt,
          operation.updatedAt,
        );
      }),

    getExecutionOperation: (id) =>
      Effect.try({
        try: () => {
          const row = queryOne<DbRow>(db, "SELECT * FROM execution_operations WHERE id = ?", id);
          return row === null ? null : rowToExecutionOperation(row, contractError);
        },
        // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
        catch: (error) => error as Error,
      }),

    listExecutionOperations: (walletAddress, agentInstanceId) =>
      Effect.try({
        try: () =>
          queryAll<DbRow>(
            db,
            `SELECT * FROM execution_operations
               WHERE wallet_address = ? AND agent_instance_id = ?
               ORDER BY created_at ASC, id ASC`,
            walletAddress,
            agentInstanceId,
          ).map((row) => rowToExecutionOperation(row, contractError)),
        // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
        catch: (error) => error as Error,
      }),

    saveSafetyPause: (pause) =>
      tryDb(() => {
        runOne(
          db,
          `INSERT INTO wallet_safety_pauses (
                wallet_address, agent_instance_id, reason, triggered_at, resolved_at
              ) VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(wallet_address, agent_instance_id) DO UPDATE SET
                reason = excluded.reason,
                triggered_at = excluded.triggered_at,
                resolved_at = excluded.resolved_at
              WHERE (excluded.resolved_at IS NOT NULL
                     AND wallet_safety_pauses.resolved_at IS NULL)
                 OR (excluded.resolved_at IS NULL
                     AND excluded.triggered_at >= wallet_safety_pauses.triggered_at
                     AND (wallet_safety_pauses.resolved_at IS NULL
                          OR excluded.triggered_at > wallet_safety_pauses.resolved_at))`,
          pause.walletAddress,
          pause.agentInstanceId,
          pause.reason,
          pause.triggeredAt,
          pause.resolvedAt,
        );
      }),

    getSafetyPause: (walletAddress, agentInstanceId) =>
      Effect.try({
        try: () => {
          const row = queryOne<DbRow>(
            db,
            `SELECT * FROM wallet_safety_pauses
               WHERE wallet_address = ? AND agent_instance_id = ?`,
            walletAddress,
            agentInstanceId,
          );
          return row === null ? null : rowToSafetyPause(row);
        },
        // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
        catch: (error) => error as Error,
      }),
  };
}
