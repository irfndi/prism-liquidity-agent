import type { DbProposalsApi } from "../contracts/db-proposals.js";
import * as Effect from "effect/Effect";
import type { Database, SQLQueryBindings } from "bun:sqlite";
import type { ActionType, AgentProposal } from "../types.js";
import { PROPOSAL_CONSUMED_METADATA_PREFIX } from "../proposal-consumed.js";
import {
  PROPOSAL_PREVIEW_METADATA_PREFIX,
  proposalPreviewMetadataKey,
} from "../proposal-preview-anchor.js";
import { orNull, queryAll, queryOne, runOne, tryDb } from "./context.js";

interface ProposalRow {
  proposal_id: string;
  source: string;
  pool_address: string;
  action: string;
  confidence: number;
  position_size_usd: number | null;
  rebalance_lower_bin: number | null;
  rebalance_upper_bin: number | null;
  rebalance_slippage_bps: number | null;
  reasoning: string;
  original_action: string | null;
  original_confidence: number | null;
  status: string;
  proposed_at: number;
  expires_at: number;
  source_agent?: string | null;
}

const PROPOSAL_AGENT_META_PREFIX = "proposal_agent:";

function proposalAgentMetaKey(proposalId: string): string {
  return `${PROPOSAL_AGENT_META_PREFIX}${proposalId}`;
}

/** Delete every metadata row owned by one proposal id (attribution + preview anchor). */
function deleteProposalMetadata(db: Database, proposalId: string): void {
  runOne(db, "DELETE FROM metadata WHERE key = ?", proposalAgentMetaKey(proposalId));
  runOne(db, "DELETE FROM metadata WHERE key = ?", proposalPreviewMetadataKey(proposalId));
}

/** Drop metadata rows under `prefix` whose proposal row no longer exists. */
function cleanupOrphanProposalMetadata(db: Database, prefix: string): void {
  runOne(
    db,
    "DELETE FROM metadata WHERE key LIKE ? AND substr(key, ?) NOT IN (SELECT proposal_id FROM proposals)",
    `${prefix}%`,
    prefix.length + 1,
  );
}

/** Proposal SELECT with harness attribution joined from the metadata table (no migration). */
function queryProposalRows(
  db: Database,
  whereSql: string,
  params: ReadonlyArray<SQLQueryBindings>,
  orderSql: string,
): ProposalRow[] {
  return queryAll<ProposalRow>(
    db,
    `SELECT p.*, m.value AS source_agent
       FROM proposals p
       LEFT JOIN metadata m ON m.key = ('proposal_agent:' || p.proposal_id)
       ${whereSql} ${orderSql}`,
    ...params,
  );
}

/** Drop metadata rows (agent attribution + preview anchor) whose proposal row is gone. */
function cleanupOrphanProposalMetadataRows(db: Database): void {
  cleanupOrphanProposalMetadata(db, PROPOSAL_AGENT_META_PREFIX);
  cleanupOrphanProposalMetadata(db, PROPOSAL_PREVIEW_METADATA_PREFIX);
}

/**
 * Retry the cleanup of CONSUMED proposals whose delete and status writes both
 * failed. Their durable marker proves the daemon already dispatched the row, so
 * once storage accepts writes again the row must stop counting toward the queue
 * limit or blocking a same-pool proposal with `approved_exists` — the engine no
 * longer dispatches it.
 *
 * The retry is the STATUS write the consumer could not complete, not a delete:
 * the row (and its marker) stay as history/replay evidence, so an idempotent
 * retry carrying the same proposal id still returns the stored row instead of
 * resurrecting a consumed intent as a fresh pending one.
 */
function retireConsumedProposals(db: Database): void {
  const idOffset = PROPOSAL_CONSUMED_METADATA_PREFIX.length + 1;
  runOne(
    db,
    "UPDATE proposals SET status = 'rejected', approved_at = NULL WHERE status IN ('approved', 'executing') AND proposal_id IN (SELECT substr(key, ?) FROM metadata WHERE key LIKE ?)",
    idOffset,
    `${PROPOSAL_CONSUMED_METADATA_PREFIX}%`,
  );
  // A marker whose row is gone for another reason is pure metadata weight: it
  // guards nothing it could still replay.
  runOne(
    db,
    "DELETE FROM metadata WHERE key LIKE ? AND substr(key, ?) NOT IN (SELECT proposal_id FROM proposals)",
    `${PROPOSAL_CONSUMED_METADATA_PREFIX}%`,
    idOffset,
  );
}

function narrowProposalStatus(status: string): AgentProposal["status"] {
  return status === "approved" || status === "executing" || status === "rejected"
    ? status
    : "pending";
}

function narrowProposalSource(source: string): AgentProposal["source"] {
  return source === "mcp" ? "mcp" : "cli";
}

function narrowProposalAction(action: string): ActionType {
  if (action === "ENTER" || action === "EXIT" || action === "REBALANCE") return action;
  return "HOLD";
}

function proposalOptionalFields(
  row: ProposalRow,
): Pick<
  AgentProposal,
  "positionSizeUsd" | "rebalanceParams" | "originalAction" | "originalConfidence"
> {
  return {
    ...(row.position_size_usd !== null && { positionSizeUsd: Number(row.position_size_usd) }),
    ...(row.rebalance_lower_bin !== null &&
      row.rebalance_upper_bin !== null && {
        rebalanceParams: {
          newLowerBinId: Number(row.rebalance_lower_bin),
          newUpperBinId: Number(row.rebalance_upper_bin),
          slippageBps: Number(row.rebalance_slippage_bps ?? 0),
        },
      }),
    ...(row.original_action !== null && {
      // SAFETY: stored actions are written only from the ActionType-validated proposal parser (engine/proposal-schema.ts); unknown values were already narrowed by narrowProposalAction at write time.
      originalAction: row.original_action as ActionType,
    }),
    ...(row.original_confidence !== null && {
      originalConfidence: Number(row.original_confidence),
    }),
  };
}

function rowToProposal(row: ProposalRow): AgentProposal {
  const sourceAgent = row.source_agent?.trim();
  const base: AgentProposal = {
    proposalId: row.proposal_id,
    source: narrowProposalSource(row.source),
    poolAddress: row.pool_address,
    action: narrowProposalAction(row.action),
    confidence: Number(row.confidence),
    reasoning: row.reasoning ?? "",
    proposedAt: Number(row.proposed_at),
    expiresAt: Number(row.expires_at),
    status: narrowProposalStatus(row.status),
    ...proposalOptionalFields(row),
  };
  return sourceAgent !== undefined && sourceAgent.length > 0 ? { ...base, sourceAgent } : base;
}

function approvedExistsResult(
  approved: ProposalRow,
  proposal: AgentProposal,
): EnqueueProposalResult {
  const approvedSourceAgent = approved.source_agent?.trim() || null;
  return {
    status: "rejected",
    reason: "approved_exists",
    conflict: {
      poolAddress: proposal.poolAddress,
      existingProposalId: approved.proposal_id,
      existingStatus: "approved",
      existingSource: narrowProposalSource(approved.source),
      existingSourceAgent: approvedSourceAgent,
      existingAction: narrowProposalAction(approved.action),
      existingConfidence: Number(approved.confidence),
      existingProposedAt: Number(approved.proposed_at),
      existingExpiresAt: Number(approved.expires_at),
      requestedSource: proposal.source,
      requestedSourceAgent: proposal.sourceAgent ?? null,
    },
  };
}

function countActiveProposals(db: Database, now: number, staleMs: number): number {
  const row = queryOne<{ n: number }>(
    db,
    "SELECT COUNT(*) AS n FROM proposals WHERE status IN ('pending', 'approved') AND expires_at >= ? AND proposed_at + ? >= ?",
    now,
    staleMs,
    now,
  );
  return Number(row?.n ?? 0);
}

function insertProposalRow(db: Database, proposal: AgentProposal, now: number): number {
  const rp = proposal.rebalanceParams;
  return runOne(
    db,
    `INSERT INTO proposals (
      proposal_id, source, pool_address, action, confidence,
      position_size_usd, rebalance_lower_bin, rebalance_upper_bin,
      rebalance_slippage_bps, reasoning, original_action,
      original_confidence, status, proposed_at, expires_at, approved_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(proposal_id) DO NOTHING`,
    proposal.proposalId,
    proposal.source,
    proposal.poolAddress,
    proposal.action,
    proposal.confidence,
    orNull(proposal.positionSizeUsd),
    rp === undefined ? null : rp.newLowerBinId,
    rp === undefined ? null : rp.newUpperBinId,
    rp === undefined ? null : rp.slippageBps,
    proposal.reasoning,
    orNull(proposal.originalAction),
    orNull(proposal.originalConfidence),
    proposal.status,
    proposal.proposedAt,
    proposal.expiresAt,
    proposal.status === "approved" ? now : null,
  );
}

function insertProposalInTransaction(
  db: Database,
  proposal: AgentProposal,
  maxQueueSize: number,
  staleMs: number,
  now: number,
): EnqueueProposalResult {
  const existing = queryProposalRows(db, "WHERE p.proposal_id = ?", [proposal.proposalId], "")[0];
  if (existing !== undefined) return { status: "exists" };
  // Expiry sweep: drop each expired pending row TOGETHER with its agent
  // attribution in this same transaction, before any rejection return. A
  // later submission reusing an expired id without sourceAgent must not
  // inherit the previous agent from an orphaned metadata row.
  const expiredIds = queryAll<{ proposal_id: string }>(
    db,
    "SELECT proposal_id FROM proposals WHERE status = 'pending' AND (expires_at < ? OR proposed_at + ? < ?)",
    now,
    staleMs,
    now,
  ).map((row) => row.proposal_id);
  runOne(
    db,
    "DELETE FROM proposals WHERE status = 'pending' AND (expires_at < ? OR proposed_at + ? < ?)",
    now,
    staleMs,
    now,
  );
  for (const expiredId of expiredIds) {
    deleteProposalMetadata(db, expiredId);
  }
  // A consumed row whose delete/status write failed still reads `approved`.
  // Now that storage accepts writes, retire it before the same-pool and
  // capacity checks so it can neither block a new proposal nor hold a queue
  // slot (the marker stays: same-id retries must not resurrect the intent).
  retireConsumedProposals(db);
  const samePool = queryProposalRows(
    db,
    "WHERE p.pool_address = ? AND p.status IN ('pending', 'approved') AND p.expires_at >= ? AND p.proposed_at + ? >= ?",
    [proposal.poolAddress, now, staleMs, now],
    "ORDER BY p.proposed_at ASC",
  );
  const approved = samePool.find((row) => row.status === "approved");
  if (approved !== undefined) return approvedExistsResult(approved, proposal);
  const replacedIds = samePool
    .filter((row) => row.status === "pending")
    .map((row) => row.proposal_id);
  const otherCount = countActiveProposals(db, now, staleMs) - replacedIds.length;
  if (otherCount >= maxQueueSize) return { status: "rejected", reason: "queue_full" };
  for (const id of replacedIds) {
    runOne(db, "DELETE FROM proposals WHERE proposal_id = ?", id);
    deleteProposalMetadata(db, id);
  }
  const changes = insertProposalRow(db, proposal, now);
  if (changes > 0 && proposal.sourceAgent !== undefined) {
    runOne(
      db,
      "INSERT OR REPLACE INTO metadata (key, value, updated_at) VALUES (?, ?, ?)",
      proposalAgentMetaKey(proposal.proposalId),
      proposal.sourceAgent,
      now,
    );
  }
  cleanupOrphanProposalMetadataRows(db);
  if (changes === 0) return { status: "exists" };
  return replacedIds.length > 0 ? { status: "replaced", replacedIds } : { status: "enqueued" };
}

/** Structured conflict metadata for a rejected proposal enqueue. */
interface ProposalConflict {
  readonly poolAddress: string;
  readonly existingProposalId?: string;
  readonly existingStatus?: AgentProposal["status"];
  readonly existingSource?: AgentProposal["source"];
  readonly existingSourceAgent?: string | null;
  readonly existingAction?: ActionType;
  readonly existingConfidence?: number;
  readonly existingProposedAt?: number;
  readonly existingExpiresAt?: number;
  readonly requestedSource?: AgentProposal["source"];
  readonly requestedSourceAgent?: string | null;
}

/** Result of attempting to enqueue an agent proposal into the DB queue. */
type EnqueueProposalResult =
  | { readonly status: "enqueued" }
  | { readonly status: "replaced"; readonly replacedIds: ReadonlyArray<string> }
  | { readonly status: "exists" }
  | {
      readonly status: "rejected";
      readonly reason: "queue_full" | "approved_exists";
      readonly conflict?: ProposalConflict;
    };

type ProposalStore = Pick<
  DbProposalsApi,
  | "insertProposal"
  | "listProposals"
  | "getProposal"
  | "setProposalStatus"
  | "claimProposalExecution"
  | "releaseProposalExecutionClaim"
  | "approveProposalIfFresh"
  | "rejectProposalIfReviewed"
  | "deleteProposal"
  | "pruneProposals"
>;

export function createProposalStore(db: Database): ProposalStore {
  return {
    insertProposal: (proposal, maxQueueSize, staleMs = 1_800_000) =>
      Effect.try({
        try: (): EnqueueProposalResult => {
          const now = proposal.proposedAt;
          let result: EnqueueProposalResult = { status: "enqueued" };
          // IMMEDIATE acquires the SQLite write lock before the reads in
          // insertProposalInTransaction (expired sweep, same-pool conflict,
          // capacity count): a deferred transaction that reads first can
          // otherwise fail the lock upgrade with SQLITE_BUSY_SNAPSHOT when the
          // daemon/another CLI writes between the read and the insert.
          db.transaction(() => {
            // Idempotency race: a concurrent retry with the same client
            // id may have landed between the caller's existence check
            // and this insert — report the stored row, never defect.
            result = insertProposalInTransaction(db, proposal, maxQueueSize, staleMs, now);
          }).immediate();
          return result;
        },
        catch: (e) =>
          new Error(`insertProposal failed: ${e instanceof Error ? e.message : String(e)}`),
      }),

    listProposals: (filter) =>
      tryDb(() => {
        const clauses: string[] = [];
        const params: SQLQueryBindings[] = [];
        if (filter?.poolAddress !== undefined) {
          clauses.push("p.pool_address = ?");
          params.push(filter.poolAddress);
        }
        if (filter?.statuses !== undefined && filter.statuses.length > 0) {
          clauses.push(`p.status IN (${filter.statuses.map(() => "?").join(", ")})`);
          params.push(...filter.statuses);
        }
        if (filter?.activeOnly !== undefined) {
          clauses.push(
            "p.status IN ('pending', 'approved') AND p.expires_at >= ? AND p.proposed_at + ? >= ?",
          );
          params.push(filter.activeOnly.now, filter.activeOnly.staleMs, filter.activeOnly.now);
        }
        const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
        return queryProposalRows(db, where, params, "ORDER BY p.proposed_at ASC").map(
          rowToProposal,
        );
      }),

    getProposal: (proposalId) =>
      tryDb(() => {
        const row = queryProposalRows(db, "WHERE p.proposal_id = ?", [proposalId], "")[0];
        return row ? rowToProposal(row) : null;
      }),

    claimProposalExecution: (proposalId, now = Date.now()) =>
      tryDb(() => {
        const changes = runOne(
          db,
          "UPDATE proposals SET status = 'executing', approved_at = ? WHERE proposal_id = ? AND status = 'approved'",
          now,
          proposalId,
        );
        return changes > 0;
      }),
    releaseProposalExecutionClaim: (proposalId) =>
      tryDb(() => {
        const changes = runOne(
          db,
          "UPDATE proposals SET status = 'approved' WHERE proposal_id = ? AND status = 'executing'",
          proposalId,
        );
        return changes > 0;
      }),
    setProposalStatus: (proposalId, status, fromStatuses) =>
      tryDb(() => {
        // Optional from-guard closes the read-then-write race for the
        // CLI approve/reject boundary (daemon may have consumed the row).
        const guard =
          fromStatuses !== undefined && fromStatuses.length > 0
            ? ` AND status IN (${fromStatuses.map(() => "?").join(", ")})`
            : "";
        const changes = runOne(
          db,
          `UPDATE proposals SET status = ?, approved_at = ? WHERE proposal_id = ?${guard}`,
          status,
          status === "approved" ? Date.now() : null,
          proposalId,
          ...(fromStatuses ?? []),
        );
        return changes > 0;
      }),

    approveProposalIfFresh: (proposal, staleMs, now = Date.now) =>
      tryDb(() => {
        // BEGIN IMMEDIATE acquires the SQLite write lock BEFORE the clock
        // is sampled: a concurrent writer can otherwise stretch the wait
        // past `expiresAt` while the predicates still use a pre-wait time.
        // The WHERE also binds the REVIEWED row's timestamps, so a
        // replacement under the same id can never be approved.
        return db
          .transaction(() => {
            const approvedAt = now();
            const changes = runOne(
              db,
              "UPDATE proposals SET status = 'approved', approved_at = ? WHERE proposal_id = ? AND status = 'pending' AND proposed_at = ? AND expires_at = ? AND expires_at >= ? AND proposed_at + ? >= ?",
              approvedAt,
              proposal.proposalId,
              proposal.proposedAt,
              proposal.expiresAt,
              approvedAt,
              staleMs,
              approvedAt,
            );
            return changes > 0;
          })
          .immediate();
      }),

    // Single conditional UPDATE: the WHERE binds the REVIEWED row's
    // timestamps, so a replacement recreated under the same id can never be
    // rejected by a stale review (mirrors approveProposalIfFresh minus the
    // freshness predicates — rejecting a stale pending row stays allowed).
    rejectProposalIfReviewed: (proposal) =>
      tryDb(() => {
        const changes = runOne(
          db,
          "UPDATE proposals SET status = 'rejected', approved_at = NULL WHERE proposal_id = ? AND status = 'pending' AND proposed_at = ? AND expires_at = ?",
          proposal.proposalId,
          proposal.proposedAt,
          proposal.expiresAt,
        );
        return changes > 0;
      }),

    deleteProposal: (proposalId) =>
      Effect.try({
        try: () => {
          // Atomic: a concurrent enqueue can reuse the id between two
          // separate deletes, and the second delete would then strip the
          // NEW proposal's attribution instead of the old one's.
          db.transaction(() => {
            runOne(db, "DELETE FROM proposals WHERE proposal_id = ?", proposalId);
            deleteProposalMetadata(db, proposalId);
          })();
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),

    pruneProposals: (now, staleMs) =>
      tryDb(() => {
        runOne(
          db,
          "DELETE FROM proposals WHERE status = 'pending' AND (expires_at < ? OR proposed_at + ? < ?)",
          now,
          staleMs,
          now,
        );
        runOne(
          db,
          "UPDATE proposals SET status = 'rejected', approved_at = NULL WHERE status IN ('approved', 'executing') AND (expires_at < ? OR proposed_at + ? < ?)",
          now,
          staleMs,
          now,
        );
        cleanupOrphanProposalMetadataRows(db);
      }),
  };
}
