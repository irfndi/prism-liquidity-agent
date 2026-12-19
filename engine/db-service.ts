import { Effect, Layer } from "effect";
import { existsSync } from "node:fs";
import { Database, type SQLQueryBindings } from "bun:sqlite";
import {
  createDatabase,
  hasVecMemoryTable,
  runDbLifecycleMaintenance,
  setupCustomSQLite,
} from "./db.js";
import { getEmbedding } from "./embeddings.js";
import type {
  MemoryEntry,
  MemoryCategory,
  OrcaPaperPositionRecord,
  PoolSnapshot,
  RaydiumPaperPositionRecord,
  RaydiumPoolSnapshot,
  RaydiumVenue,
  BinArray,
  SignalSnapshot,
  SignalWeights,
  ExecutionOperationRecord,
  ExecutionOperationStatus,
  ExecutionOperationType,
  SafetyPauseRecord,
  SettlementAsset,
  SettlementJobRecord,
  SettlementJobStatus,
  TokenCandidateRecord,
  TokenCandidateState,
  ActionType,
  AgentProposal,
  SystemOneBudgetReservationRecord,
  SystemOneVerdictRecord,
} from "./types.js";
import { DbService, type DbApi, type EnqueueProposalResult, type JsonValue } from "./services.js";
import { bigintReplacer } from "./bigint-json.js";
import { randomUUID } from "crypto";
import { PersistenceContractError } from "./errors.js";
import { auditRows, readClosedPositionsSince } from "./pnl-audit.js";
import { PROPOSAL_CONSUMED_METADATA_PREFIX } from "./proposal-consumed.js";
import type { VenueId } from "./venue.js";

/**
 * Metadata flag recording that the legacy raw-price → real-price backfill has
 * been applied. Written in the SAME transaction as the row rescaling so a
 * crash mid-apply rolls back and the next startup retries from scratch.
 */
export const PRICE_SCALE_MIGRATION_KEY = "price_scale_v2";

/**
 * One read-transaction view of the position ledger consumed by the harness
 * read model: active rows, pending-close rows, and the closed-ledger realized
 * totals all come from the same SQLite snapshot so a concurrent close can
 * neither double-count nor disappear mid-read.
 */
export interface HarnessPositionSnapshot {
  readonly activePositions: ReadonlyArray<PositionRecord>;
  readonly pendingClosePositions: ReadonlyArray<PositionRecord>;
  readonly closedRealizedPnlUsd: number;
  readonly closedRealizedPnlSol: number | null;
}

export interface PositionRecord {
  /**
   * Position identity and primary key: the on-chain position pubkey for live
   * positions, a stable synthetic `paper-<pool>-<uuid>` id for paper
   * positions (legacy migrated paper rows use `paper-<pool>`).
   */
  positionId: string;
  poolAddress: string;
  positionPubKey: string | null;
  depositedUsd: number;
  currentValueUsd: number;
  /**
   * Runtime-only provenance for currentValueUsd, stamped by the per-cycle
   * value refresh: true when the mark values the holdings a close would
   * withdraw at CURRENT market inputs (a fresh on-chain position value, or a
   * paper CLMM/settlement mark priced from a fresh pool state). False for a
   * live fallback (HODL/deposit) or a paper mark priced from a cached pool
   * state — P&L-gated rules must treat that as unknown. Not persisted.
   */
  valueMarkKnown?: boolean;
  /**
   * Runtime-only lifetime range counters hydrated from position metadata
   * (`position_range_stats:<positionId>`) for analytics/display. Not DB
   * columns; absent on legacy rows.
   */
  inRangeMs?: number | null | undefined;
  trackedRangeMs?: number | null | undefined;
  tokenXSymbol: string;
  tokenYSymbol: string;
  /** Pool leg mints (base58), persisted for orphan-settlement attribution. */
  tokenXMint?: string | null | undefined;
  tokenYMint?: string | null | undefined;
  activeBinId: number;
  lowerBinId: number;
  upperBinId: number;
  timestamp: number;
  outOfRangeSince: number | null;
  oorCycleCount: number;
  lastFeeClaimAt: number;
  trailingStopThreshold: number | null;
  highestValueUsd: number | null;
  lastRebalanceAt: number;
  paperExitedAt: number | null;
  entrySignalTimestamp: number | null;
  entrySignalSnapshotId: number | null;
  entryPriceUsd: number | null;
  entryAmountXUsd: number | null;
  entryAmountYUsd: number | null;
  cumulativeFeesClaimedUsd: number;
  cumulativeRewardsClaimedUsd: number;
  closedAt: number | null;
  realizedPnlUsd: number | null;
  /**
   * SOL price (USD/SOL) captured at ENTER for SOL-denominated realized PnL.
   * NULL on legacy/external rows (unknown) → realizedPnlSol stays null.
   */
  entrySolPriceUsd?: number | null;
  /**
   * Realized PnL denominated in SOL (proceeds at exit SOL price minus basis
   * at entry SOL price; see computeRealizedPnlSol). NULL when the USD figure
   * is unpriced or either SOL price is unknown.
   */
  realizedPnlSol?: number | null;
  /** Fallen-angel position mode: "fallen-angel" when active, else null. */
  positionMode?: string | null;
  /** Serialized TP-ladder JSON (see engine/tp-ladder.ts); null for non-FA. */
  tpLadderJson?: string | null;
  /** Invalidation stop price; null for non-FA positions. */
  invalidationStopPrice?: number | null;
  /** Runner-mode entry (Heart Attack): true when this launch position was
   *  entered dip-anchored; the exit drawdown selection is pinned to the
   *  ENTRY mode, not the current global flag (restart-safe). */
  launchRunner?: boolean | null;
  /** Runner scale-in state (Heart Attack step 2): steps taken + the band's
   *  anchor price. Persisted so a restart cannot re-scale a filled position. */
  launchRunnerSteps?: number | null;
  launchRunnerAnchorPrice?: number | null;
  /**
   * CLMM valuation anchor (paper marks): price, bin and position value at
   * the last range-establishing event (ENTER, or REBALANCE which moves the
   * range). NULL on legacy rows → fall back to the entry anchor.
   */
  valuationAnchorPriceUsd?: number | null;
  valuationAnchorBinId?: number | null;
  valuationAnchorValueUsd?: number | null;
  /** Quote-token (token Y) USD price at the valuation anchor (#325). NULL on
   *  legacy/external rows → paper marks keep the legacy quote-as-$1 value. */
  valuationAnchorQuotePriceUsd?: number | null;
  /**
   * Cash spent at entry BEYOND the deposit — position/bin-array/ATA rent,
   * entry tx fee, wSOL wrap rent — measured from the wallet delta around the
   * entry transaction. It comes back as a rent refund inside the measured
   * exit delta, so the exit subtracts it to keep both sides of realized PnL
   * deposit-only. NULL on legacy rows → no subtraction (old behaviour).
   */
  entryOverheadUsd?: number | null | undefined;
  /** Direct SOL returned by the close transaction, kept separate from swap proceeds. */
  settlementCloseSolProceedsUsd?: number | null | undefined;
  /**
   * All direct-leg cash from the close tx (native SOL delta incl. rent refund
   * + stablecoin legs), kept separate from swap proceeds. NULL on legacy
   * rows → composition falls back to `settlementCloseSolProceedsUsd` (v35).
   */
  settlementDirectLegProceedsUsd?: number | null | undefined;
  /**
   * Raw direct-leg atomics (JSON) behind `settlementDirectLegProceedsUsd`:
   * native SOL lamports + stablecoin legs/rewards. Persisted so a transient
   * exit-time price outage can be repriced at settlement finalization.
   */
  settlementDirectLegAtomicsJson?: string | null | undefined;
  /** Durable marker for a close whose chain outcome is not yet known. */
  closePendingVerificationAt?: number | null | undefined;
  /** Deposit distribution the position was ENTERed with ("spot" | "curve" |
   *  "bidask"), stamped at ENTER (migration v40). NULL on legacy/external
   *  rows → rebalance falls back to Spot. Preserved through rebalances so a
   *  curve/bidask entry does not silently become Spot at the first reshape. */
  entryDistribution?: string | null | undefined;
  /** Active bin at the last range-establishing event (ENTER/REBALANCE/
   *  RESHAPE) — the Reshape-Liquidity drift anchor. NULL on legacy rows →
   *  reshape falls back to the valuation anchor bin, then stays quiet. */
  redistributionAnchorBinId?: number | null | undefined;
  /**
   * Venue identity (migration v41). Omitted or NULL on legacy rows persists
   * and reads as "meteora-dlmm" (the historical sole venue).
   */
  venue?: VenueId | undefined;
  /**
   * Venue-neutral position descriptor (migration v41). NULL on legacy/external
   * rows; existing DLMM bin columns remain authoritative for DLMM positions.
   */
  positionKind?: string | null | undefined;
  nftMint?: string | null | undefined;
  nftTokenAccount?: string | null | undefined;
  lpMint?: string | null | undefined;
  lowerTick?: number | null | undefined;
  upperTick?: number | null | undefined;
  tickSpacing?: number | null | undefined;
  /** Position liquidity in atomic units, persisted as a decimal string (bigint). */
  liquidityAtomic?: string | null | undefined;
  /** Locked/vesting liquidity in atomic units (e.g. DAMM v2 locks). */
  lockedLiquidityAtomic?: string | null | undefined;
  /** Reason a full exit is currently blocked on-chain (e.g. vesting lock). */
  exitBlockedReason?: string | null | undefined;
}

export type PositionEventType =
  | "ENTER"
  | "EXIT"
  | "EXIT_ATTEMPT"
  | "REBALANCE"
  | "CLAIM"
  | "COMPOUND";

export interface PositionEventRecord {
  id: string;
  poolAddress: string;
  positionPubKey: string | null;
  positionId: string | null;
  event: PositionEventType;
  valueUsd: number | null;
  feesUsd: number | null;
  price: number | null;
  metadata: string | null;
  createdAt: number;
}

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

/**
 * Concrete value contract for a raw SQLite row. Represents the finite set of
 * column value types SQLite can produce; rows are decoded into owner types via
 * the `rowTo*` functions at this file's I/O boundary.
 */
type DbRow = Record<string, SqlValue>;

type SqlValue = string | number | bigint | boolean | null | Uint8Array;

function queryOne<T>(db: Database, sql: string, ...params: SQLQueryBindings[]): T | null {
  return db.query<T, SQLQueryBindings[]>(sql).get(...params);
}

function queryAll<T>(db: Database, sql: string, ...params: SQLQueryBindings[]): T[] {
  return db.query<T, SQLQueryBindings[]>(sql).all(...params);
}

/**
 * SQLite boundary for Effect: bun:sqlite throws on locked/corrupt/malformed
 * statements, and `Effect.sync` would turn that throw into a runtime DEFECT
 * that bypasses typed recovery. `Effect.try` normalizes it into the Error
 * channel so cycle/persist/claim boundaries can `catchCause`/`catch` it
 * without crashing the daemon.
 */
function tryDb<T>(run: () => T): Effect.Effect<T, Error> {
  return Effect.try({
    try: run,
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  });
}

function runOne(db: Database, sql: string, ...params: unknown[]): number {
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  const result = (db.run as (sql: string, ...params: unknown[]) => { changes: number | bigint })(
    sql,
    ...params,
  );
  return Number(result.changes);
}

function requireOneChange(changes: number, entity: string): void {
  if (changes !== 1) throw new Error(`${entity} affected ${changes} rows; expected exactly one`);
}

/** Chunked retention pruning: bounded transactions keep WAL/RAM flat on small hosts. */
export const RETENTION_DELETE_CHUNK_SIZE = 2000;
/**
 * Backlog-drain budget per prune call. The old fixed 5-chunk cap (10k rows)
 * fell permanently behind 60k-173k snapshot writes/day; the daily prune now
 * keeps deleting chunks until the backlog is gone, bounded by BOTH a row
 * budget and a wall-clock budget so a large first run cannot block the cycle
 * or spike the WAL. Remaining rows drain on the next daily tick.
 */
export const RETENTION_PRUNE_ROW_BUDGET = 100_000;
export const RETENTION_PRUNE_TIME_BUDGET_MS = 1_500;

/** Hard lifetime cap for vec_memory rows: legacy rows beyond category TTLs are still reclaimed. */
export const VEC_MEMORY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** Hard table row cap for vec_memory (~7.5 MB at 384-dim embeddings + text). */
export const VEC_MEMORY_MAX_ROWS = 5000;
export const VEC_MEMORY_PRUNE_CHUNK_SIZE = 1000;
export const VEC_MEMORY_PRUNE_MAX_CHUNKS = 5;

function deleteChunkedByRowid(
  db: Database,
  table: string,
  whereSql: string,
  params: ReadonlyArray<SQLQueryBindings>,
  chunkSize = RETENTION_DELETE_CHUNK_SIZE,
  rowBudget = RETENTION_PRUNE_ROW_BUDGET,
  timeBudgetMs = RETENTION_PRUNE_TIME_BUDGET_MS,
): number {
  let total = 0;
  const startedAt = Date.now();
  while (total < rowBudget) {
    const changes = runOne(
      db,
      `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${whereSql} LIMIT ?)`,
      ...params,
      chunkSize,
    );
    total += changes;
    if (changes < chunkSize) break;
    if (Date.now() - startedAt >= timeBudgetMs) break;
  }
  return total;
}

function isVecMemoryMissingError(e: Error): boolean {
  return e.message.includes("no such table: vec_memory");
}

/**
 * Serialize an arbitrary JSON-serializable value at the persistence boundary.
 * Accepts any value (including SDK/service objects) and stringifies it; a
 * generic keeps the boundary open without an `unknown` escape hatch.
 */
function serializeJson<T>(value: T): string | null {
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

// BinArray.bins[].reserveX/reserveY/liquiditySupply are bigint; bigintReplacer
// in ./bigint-json.ts encodes them as decimal strings (readSnapshot reverses it).
function serializeBinArray(binArray: BinArray): string {
  return JSON.stringify(binArray, bigintReplacer);
}

// Parsed shape of a stored bin: reserveX/reserveY/liquiditySupply are bigint,
// which bigintReplacer encodes as decimal strings.
interface ParsedBinData {
  binId: number;
  price: number;
  reserveX: string;
  reserveY: string;
  liquiditySupply: string;
}

/** Parse stored bin-array JSON at the DB boundary; null when malformed. */
function parseBinData(json: string): {
  lowerBinId: number;
  upperBinId: number;
  activeBinId: number;
  binStep?: number;
  reservesKnown?: boolean;
  bins: ParsedBinData[];
} | null {
  try {
    // SAFETY: The parse is wrapped; the asserted contract is established by the caller's schema.
    return JSON.parse(json) as {
      lowerBinId: number;
      upperBinId: number;
      activeBinId: number;
      binStep?: number;
      reservesKnown?: boolean;
      bins: ParsedBinData[];
    };
  } catch {
    return null;
  }
}

function deserializeBinArray(json: string): BinArray {
  const raw = parseBinData(json);
  if (raw === null) {
    throw new Error("Invalid bin-array JSON in database — cannot deserialize");
  }
  const binStep = raw.binStep != null ? Number(raw.binStep) : undefined;
  const reservesKnown = raw.reservesKnown;
  const result: BinArray = {
    lowerBinId: Number(raw.lowerBinId),
    upperBinId: Number(raw.upperBinId),
    activeBinId: Number(raw.activeBinId),
    bins: raw.bins.map((b) => ({
      binId: Number(b.binId),
      price: Number(b.price),
      reserveX: BigInt(String(b.reserveX)),
      reserveY: BigInt(String(b.reserveY)),
      liquiditySupply: BigInt(String(b.liquiditySupply)),
    })),
  };
  if (binStep !== undefined) result.binStep = binStep;
  if (reservesKnown !== undefined) result.reservesKnown = reservesKnown;
  return result;
}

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

function cleanupOrphanProposalAgents(db: Database): void {
  runOne(
    db,
    "DELETE FROM metadata WHERE key LIKE 'proposal_agent:%' AND substr(key, 16) NOT IN (SELECT proposal_id FROM proposals)",
  );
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
    "UPDATE proposals SET status = 'rejected' WHERE status = 'approved' AND proposal_id IN (SELECT substr(key, ?) FROM metadata WHERE key LIKE ?)",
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
  return status === "approved" || status === "rejected" ? status : "pending";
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

/** Settlement actualization payload (mirrors the DbApi finalize input). */
interface SettlementActualizationDbInput {
  readonly fromUsd: number;
  readonly toUsd: number;
  readonly fromSol: number | null;
  readonly toSol: number | null;
  readonly residualModeledCostsUsd: number;
  readonly negativeResidual: boolean;
}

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
  actualization: SettlementActualizationDbInput,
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
    readonly actualization: SettlementActualizationDbInput;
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
    readonly actualization: SettlementActualizationDbInput;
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
    runOne(db, "DELETE FROM metadata WHERE key = ?", proposalAgentMetaKey(expiredId));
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
    runOne(db, "DELETE FROM metadata WHERE key = ?", proposalAgentMetaKey(id));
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
  cleanupOrphanProposalAgents(db);
  if (changes === 0) return { status: "exists" };
  return replacedIds.length > 0 ? { status: "replaced", replacedIds } : { status: "enqueued" };
}

export const DbLive = (dbPath?: string) =>
  Layer.effect(
    DbService,
    Effect.gen(function* () {
      const db = createDatabase(dbPath);
      let dbClosed = false;

      const api: DbApi = {
        db,

        // Migration v41 venue identity + venue-neutral descriptor: venue is a
        // full-replace identity field (omitted normalizes to 'meteora-dlmm'),
        // and the nullable descriptor columns are full-replace so lock /
        // exit-blocked state can be cleared back to NULL.
        savePosition: (pos: PositionRecord) =>
          tryDb(() => {
            runOne(
              db,
              `INSERT INTO positions (
              position_id, pool_address, position_pubkey, deposited_usd, current_value_usd,
              token_x_symbol, token_y_symbol, token_x_mint, token_y_mint,
              active_bin_id, lower_bin_id, upper_bin_id,
              timestamp, out_of_range_since, oor_cycle_count, last_fee_claim_at,
              trailing_stop_threshold, highest_value_usd, last_rebalance_at, paper_exited_at,
              entry_signal_timestamp,
              entry_signal_snapshot_id,
              entry_price_usd, entry_amount_x_usd, entry_amount_y_usd,
              cumulative_fees_claimed_usd, cumulative_rewards_claimed_usd,
              closed_at, realized_pnl_usd,
              position_mode, tp_ladder_json, invalidation_stop_price, launch_runner,
              launch_runner_steps, launch_runner_anchor_price,
              valuation_anchor_price_usd, valuation_anchor_bin_id, valuation_anchor_value_usd,
              valuation_anchor_quote_price_usd,
              entry_overhead_usd, entry_sol_price_usd, realized_pnl_sol,
              settlement_close_sol_proceeds_usd, settlement_direct_leg_proceeds_usd,
              settlement_direct_leg_atomics_json,
              entry_distribution, redistribution_anchor_bin_id,
              venue, position_kind, nft_mint, nft_token_account, lp_mint, lower_tick,
              upper_tick, tick_spacing, liquidity_atomic, locked_liquidity_atomic,
              exit_blocked_reason
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(position_id) DO UPDATE SET
              pool_address = excluded.pool_address,
              position_pubkey = COALESCE(excluded.position_pubkey, positions.position_pubkey),
              deposited_usd = excluded.deposited_usd,
              current_value_usd = excluded.current_value_usd,
              token_x_symbol = excluded.token_x_symbol,
              token_y_symbol = excluded.token_y_symbol,
              token_x_mint = COALESCE(excluded.token_x_mint, positions.token_x_mint),
              token_y_mint = COALESCE(excluded.token_y_mint, positions.token_y_mint),
              active_bin_id = excluded.active_bin_id,
              lower_bin_id = excluded.lower_bin_id,
              upper_bin_id = excluded.upper_bin_id,
              timestamp = excluded.timestamp,
              out_of_range_since = excluded.out_of_range_since,
              oor_cycle_count = excluded.oor_cycle_count,
              last_fee_claim_at = excluded.last_fee_claim_at,
              trailing_stop_threshold = excluded.trailing_stop_threshold,
              highest_value_usd = excluded.highest_value_usd,
              last_rebalance_at = excluded.last_rebalance_at,
              paper_exited_at = excluded.paper_exited_at,
              entry_signal_timestamp = excluded.entry_signal_timestamp,
              entry_signal_snapshot_id = excluded.entry_signal_snapshot_id,
              entry_price_usd = COALESCE(excluded.entry_price_usd, positions.entry_price_usd),
              entry_amount_x_usd = COALESCE(excluded.entry_amount_x_usd, positions.entry_amount_x_usd),
              entry_amount_y_usd = COALESCE(excluded.entry_amount_y_usd, positions.entry_amount_y_usd),
              cumulative_fees_claimed_usd = excluded.cumulative_fees_claimed_usd,
              cumulative_rewards_claimed_usd = excluded.cumulative_rewards_claimed_usd,
              closed_at = excluded.closed_at,
              realized_pnl_usd = excluded.realized_pnl_usd,
              position_mode = COALESCE(excluded.position_mode, positions.position_mode),
              tp_ladder_json = COALESCE(excluded.tp_ladder_json, positions.tp_ladder_json),
              invalidation_stop_price = COALESCE(
                excluded.invalidation_stop_price,
                positions.invalidation_stop_price
              ),
              launch_runner = COALESCE(excluded.launch_runner, positions.launch_runner),
              launch_runner_steps = COALESCE(excluded.launch_runner_steps, positions.launch_runner_steps),
              launch_runner_anchor_price = COALESCE(
                excluded.launch_runner_anchor_price,
                positions.launch_runner_anchor_price
              ),
              valuation_anchor_price_usd = COALESCE(
                excluded.valuation_anchor_price_usd,
                positions.valuation_anchor_price_usd
              ),
              valuation_anchor_bin_id = COALESCE(
                excluded.valuation_anchor_bin_id,
                positions.valuation_anchor_bin_id
              ),
              valuation_anchor_value_usd = COALESCE(
                excluded.valuation_anchor_value_usd,
                positions.valuation_anchor_value_usd
              ),
              -- Quote price is paired with the anchor price print (#325): a
              -- re-stamp (non-null price) replaces it even with NULL (unknown
              -- at the new print); otherwise the stamped quote is kept.
              valuation_anchor_quote_price_usd = CASE
                WHEN excluded.valuation_anchor_price_usd IS NOT NULL
                THEN excluded.valuation_anchor_quote_price_usd
                ELSE positions.valuation_anchor_quote_price_usd
              END,
              entry_overhead_usd = COALESCE(
                excluded.entry_overhead_usd,
                positions.entry_overhead_usd
              ),
              entry_sol_price_usd = COALESCE(
                excluded.entry_sol_price_usd,
                positions.entry_sol_price_usd
              ),
              realized_pnl_sol = excluded.realized_pnl_sol,
              settlement_close_sol_proceeds_usd = COALESCE(
                excluded.settlement_close_sol_proceeds_usd,
                positions.settlement_close_sol_proceeds_usd
              ),
              settlement_direct_leg_proceeds_usd = COALESCE(
                excluded.settlement_direct_leg_proceeds_usd,
                positions.settlement_direct_leg_proceeds_usd
              ),
              settlement_direct_leg_atomics_json = COALESCE(
                excluded.settlement_direct_leg_atomics_json,
                positions.settlement_direct_leg_atomics_json
              ),
              entry_distribution = COALESCE(
                excluded.entry_distribution,
                positions.entry_distribution
              ),
              redistribution_anchor_bin_id = COALESCE(
                excluded.redistribution_anchor_bin_id,
                positions.redistribution_anchor_bin_id
              ),
              venue = excluded.venue,
              position_kind = excluded.position_kind,
              nft_mint = excluded.nft_mint,
              nft_token_account = excluded.nft_token_account,
              lp_mint = excluded.lp_mint,
              lower_tick = excluded.lower_tick,
              upper_tick = excluded.upper_tick,
              tick_spacing = excluded.tick_spacing,
              liquidity_atomic = excluded.liquidity_atomic,
              locked_liquidity_atomic = excluded.locked_liquidity_atomic,
              exit_blocked_reason = excluded.exit_blocked_reason`,
              pos.positionId,
              pos.poolAddress,
              pos.positionPubKey,
              pos.depositedUsd,
              pos.currentValueUsd,
              pos.tokenXSymbol,
              pos.tokenYSymbol,
              orNull(pos.tokenXMint),
              orNull(pos.tokenYMint),
              pos.activeBinId,
              pos.lowerBinId,
              pos.upperBinId,
              pos.timestamp,
              pos.outOfRangeSince,
              pos.oorCycleCount,
              pos.lastFeeClaimAt,
              pos.trailingStopThreshold,
              pos.highestValueUsd,
              pos.lastRebalanceAt,
              pos.paperExitedAt,
              pos.entrySignalTimestamp,
              pos.entrySignalSnapshotId,
              pos.entryPriceUsd,
              pos.entryAmountXUsd,
              pos.entryAmountYUsd,
              pos.cumulativeFeesClaimedUsd,
              pos.cumulativeRewardsClaimedUsd,
              pos.closedAt,
              pos.realizedPnlUsd,
              orNull(pos.positionMode),
              orNull(pos.tpLadderJson),
              orNull(pos.invalidationStopPrice),
              writeBooleanColumn(pos.launchRunner),
              orNull(pos.launchRunnerSteps),
              orNull(pos.launchRunnerAnchorPrice),
              orNull(pos.valuationAnchorPriceUsd),
              orNull(pos.valuationAnchorBinId),
              orNull(pos.valuationAnchorValueUsd),
              orNull(pos.valuationAnchorQuotePriceUsd),
              orNull(pos.entryOverheadUsd),
              orNull(pos.entrySolPriceUsd),
              orNull(pos.realizedPnlSol),
              orNull(pos.settlementCloseSolProceedsUsd),
              orNull(pos.settlementDirectLegProceedsUsd),
              orNull(pos.settlementDirectLegAtomicsJson),
              orNull(pos.entryDistribution),
              orNull(pos.redistributionAnchorBinId),
              pos.venue ?? "meteora-dlmm",
              orNull(pos.positionKind),
              orNull(pos.nftMint),
              orNull(pos.nftTokenAccount),
              orNull(pos.lpMint),
              orNull(pos.lowerTick),
              orNull(pos.upperTick),
              orNull(pos.tickSpacing),
              orNull(pos.liquidityAtomic),
              orNull(pos.lockedLiquidityAtomic),
              orNull(pos.exitBlockedReason),
            );
          }),

        getPosition: (positionId) =>
          tryDb(() => {
            const row = queryOne<DbRow>(
              db,
              "SELECT * FROM positions WHERE position_id = ?",
              positionId,
            );
            return row ? rowToPosition(row) : null;
          }),

        getAllPositions: () =>
          tryDb(() => {
            const rows = queryAll<DbRow>(
              db,
              "SELECT * FROM positions WHERE paper_exited_at IS NULL AND closed_at IS NULL AND close_pending_verification_at IS NULL",
            );
            return rows.map(rowToPosition);
          }),

        getPaperExitedPositions: () =>
          tryDb(() => {
            const rows = queryAll<DbRow>(
              db,
              "SELECT * FROM positions WHERE paper_exited_at IS NOT NULL ORDER BY paper_exited_at DESC",
            );
            return rows.map(rowToPosition);
          }),

        // AX-PERF: the pool kill switches and System One loss-streak input
        // only need identity + realized USD. Project those three columns
        // instead of materializing the whole closed ledger (~40 cols/row,
        // unbounded lifetime history).
        getClosedPnlObservations: () =>
          Effect.try({
            try: () => {
              const rows = queryAll<DbRow>(
                db,
                `SELECT position_id, pool_address, realized_pnl_usd FROM positions
                 WHERE closed_at IS NOT NULL OR paper_exited_at IS NOT NULL
                 ORDER BY COALESCE(closed_at, paper_exited_at) DESC, timestamp DESC, rowid DESC`,
              );
              return rows.map((row) => ({
                positionId: String(row.position_id ?? ""),
                poolAddress: String(row.pool_address ?? ""),
                realizedPnlUsd: nullableNumberColumn(row.realized_pnl_usd),
              }));
            },
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),

        getClosedPositions: () =>
          Effect.try({
            try: () => {
              const rows = queryAll<DbRow>(
                db,
                `SELECT * FROM positions
                 WHERE closed_at IS NOT NULL OR paper_exited_at IS NOT NULL
                 ORDER BY COALESCE(closed_at, paper_exited_at) DESC`,
              );
              return rows.map(rowToPosition);
            },
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),

        // AX-PERF: SQL-side window for the rolling halt — newest known
        // realizations only (finite bounds mirror the JS Number.isFinite
        // filter; SQLite stores NaN as NULL so IS NOT NULL covers it).
        getRecentClosedRealizations: ({ limit, useSol, sinceClosedAtMs }) =>
          tryDb(() => {
            // M1 (review): config clamps the window to >=1 but never floors;
            // a fractional LIMIT bound throws SQLITE_MISMATCH in bun:sqlite
            // (silently fail-opening the halt). Legacy JS floored — mirror it.
            const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 1;
            const col = useSol ? "realized_pnl_sol" : "realized_pnl_usd";
            const rows = queryAll<DbRow>(
              db,
              `SELECT realized_pnl_usd, realized_pnl_sol,
                      COALESCE(closed_at, paper_exited_at) AS closed_at
               FROM positions
               WHERE (closed_at IS NOT NULL OR paper_exited_at IS NOT NULL)
                 AND ${col} IS NOT NULL AND ${col} > -1e308 AND ${col} < 1e308
                 AND (? IS NULL OR COALESCE(closed_at, paper_exited_at) > ?)
               ORDER BY COALESCE(closed_at, paper_exited_at) DESC, timestamp DESC
               LIMIT ?`,
              sinceClosedAtMs ?? null,
              sinceClosedAtMs ?? null,
              safeLimit,
            );
            return rows.map((r) => ({
              realizedPnlUsd: r.realized_pnl_usd == null ? null : Number(r.realized_pnl_usd),
              realizedPnlSol: r.realized_pnl_sol == null ? null : Number(r.realized_pnl_sol),
              closedAt: r.closed_at == null ? null : Number(r.closed_at),
            }));
          }),

        getDailyRealizedPnlSum: (dayStartMs) =>
          Effect.try({
            try: () => {
              const row = queryOne<{ s: number }>(
                db,
                `SELECT COALESCE(SUM(realized_pnl_usd), 0) AS s FROM positions
                 WHERE closed_at IS NOT NULL AND closed_at >= ?
                   AND realized_pnl_usd IS NOT NULL
                   AND realized_pnl_usd > -1e308 AND realized_pnl_usd < 1e308`,
                dayStartMs,
              );
              return Number(row?.s ?? 0);
            },
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),

        getRealizedPnlTotal: () =>
          Effect.try({
            try: () => {
              const row = queryOne<{ s: number }>(
                db,
                `SELECT COALESCE(SUM(realized_pnl_usd), 0) AS s FROM positions
                 WHERE (closed_at IS NOT NULL OR paper_exited_at IS NOT NULL)
                   AND realized_pnl_usd IS NOT NULL
                   AND realized_pnl_usd > -1e308 AND realized_pnl_usd < 1e308`,
              );
              return Number(row?.s ?? 0);
            },
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),

        readHarnessPositionSnapshot: () =>
          Effect.try({
            try: () =>
              db.transaction(() => {
                const activeRows = queryAll<DbRow>(
                  db,
                  "SELECT * FROM positions WHERE paper_exited_at IS NULL AND closed_at IS NULL AND close_pending_verification_at IS NULL",
                );
                const pendingRows = queryAll<DbRow>(
                  db,
                  "SELECT * FROM positions WHERE close_pending_verification_at IS NOT NULL AND closed_at IS NULL AND paper_exited_at IS NULL",
                );
                const usdRow = queryOne<{ s: number }>(
                  db,
                  `SELECT COALESCE(SUM(realized_pnl_usd), 0) AS s FROM positions
                   WHERE (closed_at IS NOT NULL OR paper_exited_at IS NOT NULL)
                     AND realized_pnl_usd IS NOT NULL
                     AND realized_pnl_usd > -1e308 AND realized_pnl_usd < 1e308`,
                );
                const solRow = queryOne<{ s: number | null; n: number }>(
                  db,
                  `SELECT SUM(realized_pnl_sol) AS s, COUNT(realized_pnl_sol) AS n FROM positions
                   WHERE (closed_at IS NOT NULL OR paper_exited_at IS NOT NULL)
                     AND realized_pnl_sol IS NOT NULL
                     AND realized_pnl_sol > -1e308 AND realized_pnl_sol < 1e308`,
                );
                const solKnown =
                  solRow !== null && Number(solRow.n) > 0 && solRow.s !== null
                    ? Number(solRow.s)
                    : null;
                return {
                  activePositions: activeRows.map(rowToPosition),
                  pendingClosePositions: pendingRows.map(rowToPosition),
                  closedRealizedPnlUsd: Number(usdRow?.s ?? 0),
                  closedRealizedPnlSol:
                    solKnown !== null && Number.isFinite(solKnown) ? solKnown : null,
                };
              })(),
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),

        getDailyRealizedPnlSumSol: (dayStartMs) =>
          Effect.try({
            try: () => {
              const row = queryOne<{ s: number }>(
                db,
                `SELECT COALESCE(SUM(realized_pnl_sol), 0) AS s FROM positions
                 WHERE closed_at IS NOT NULL AND closed_at >= ?
                   AND realized_pnl_sol IS NOT NULL
                   AND realized_pnl_sol > -1e308 AND realized_pnl_sol < 1e308`,
                dayStartMs,
              );
              return Number(row?.s ?? 0);
            },
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),

        getHotWindowRealizedSumSince: (dayStartMs) =>
          tryDb(() => {
            const row = queryOne<{ s: number }>(
              db,
              `SELECT COALESCE(SUM(realized_pnl_usd), 0) AS s FROM positions
               WHERE position_mode = 'hot-window'
                 AND COALESCE(closed_at, paper_exited_at) >= ?
                 AND COALESCE(closed_at, paper_exited_at) < ?
                 AND (realized_pnl_usd IS NULL OR (realized_pnl_usd > -1e308 AND realized_pnl_usd < 1e308))`,
              dayStartMs,
              dayStartMs + 86_400_000,
            );
            return Number(row?.s ?? 0);
          }),

        getLatestHotWindowLossCloseAt: (poolAddress, sinceMs) =>
          tryDb(() => {
            const row = queryOne<{ latest: number | null }>(
              db,
              `SELECT MAX(COALESCE(closed_at, paper_exited_at)) AS latest FROM positions
               WHERE position_mode = 'hot-window'
                 AND pool_address = ?
                 AND COALESCE(closed_at, paper_exited_at) >= ?
                 AND realized_pnl_usd IS NOT NULL
                 AND realized_pnl_usd < 0
                 AND realized_pnl_usd > -1e308 AND realized_pnl_usd < 1e308`,
              poolAddress,
              sinceMs,
            );
            return row?.latest === null || row?.latest === undefined ? null : Number(row.latest);
          }),

        countPoolClosedEntriesOpenedOnDay: (poolAddress, dayStartMs) =>
          tryDb(() => {
            // Hot-window closes are exempt from the churn guard (program.ts
            // explicitly skips them for open rows too); keep NULL and every
            // other position_mode counted.
            const row = queryOne<{ n: number }>(
              db,
              `SELECT COUNT(*) AS n FROM positions
               WHERE pool_address = ?
                 AND (closed_at IS NOT NULL OR paper_exited_at IS NOT NULL)
                 AND (position_mode IS NULL OR position_mode <> 'hot-window')
                 AND timestamp >= ? AND timestamp < ?`,
              poolAddress,
              dayStartMs,
              dayStartMs + 86_400_000,
            );
            return Number(row?.n ?? 0);
          }),

        getPaperClosedRealizedSum: () =>
          tryDb(() => {
            const row = queryOne<{ s: number }>(
              db,
              `SELECT COALESCE(SUM(realized_pnl_usd), 0) AS s FROM positions
               WHERE position_pubkey IS NULL
                 AND (closed_at IS NOT NULL OR paper_exited_at IS NOT NULL)
                 AND realized_pnl_usd IS NOT NULL
                 AND realized_pnl_usd > -1e308 AND realized_pnl_usd < 1e308`,
            );
            return Number(row?.s ?? 0);
          }),

        auditRecentCloses: (sinceMs) =>
          tryDb(() => {
            // Fail-open by contract (DbApi declares `never`): a failed audit
            // read must never break the scan cycle. It resolves null (NOT an
            // empty audit) so the caller retains its watermark and retries
            // the same window next cycle — returning an empty audit here
            // would let the caller advance past closes it never checked.
            // Logged loudly: a silently-swallowed throw would disable the
            // invariant forever while looking clean.
            try {
              return auditRows(readClosedPositionsSince(db, sinceMs));
            } catch (error) {
              console.error("[db] auditRecentCloses failed; cycle PnL audit deferred", {
                error: error instanceof Error ? error.message : String(error),
              });
              return null;
            }
          }),

        deletePosition: (positionId) =>
          tryDb(() => {
            runOne(db, "DELETE FROM positions WHERE position_id = ?", positionId);
          }),

        markPaperExited: (positionId) =>
          tryDb(() => {
            runOne(
              db,
              "UPDATE positions SET paper_exited_at = ? WHERE position_id = ?",
              Date.now(),
              positionId,
            );
          }),

        closePosition: (positionId, realizedPnlUsd, realizedPnlSol, currentValueUsd) =>
          Effect.try({
            try: () => {
              requireOneChange(
                runOne(
                  db,
                  "UPDATE positions SET closed_at = ?, realized_pnl_usd = ?, realized_pnl_sol = ?, current_value_usd = COALESCE(?, current_value_usd), close_pending_verification_at = NULL WHERE position_id = ?",
                  Date.now(),
                  realizedPnlUsd,
                  realizedPnlSol ?? null,
                  currentValueUsd ?? null,
                  positionId,
                ),
                `closePosition ${positionId}`,
              );
            },
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),

        markClosePendingVerification: (positionId, at) =>
          Effect.try({
            try: () => {
              requireOneChange(
                runOne(
                  db,
                  "UPDATE positions SET close_pending_verification_at = ? WHERE position_id = ?",
                  at,
                  positionId,
                ),
                `markClosePendingVerification ${positionId}`,
              );
            },
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),

        clearClosePendingVerification: (positionId) =>
          Effect.try({
            try: () => {
              requireOneChange(
                runOne(
                  db,
                  "UPDATE positions SET close_pending_verification_at = NULL WHERE position_id = ?",
                  positionId,
                ),
                `clearClosePendingVerification ${positionId}`,
              );
            },
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),

        getPendingCloseVerificationPositions: () =>
          tryDb(() => {
            const rows = queryAll<DbRow>(
              db,
              "SELECT position_id FROM positions WHERE close_pending_verification_at IS NOT NULL",
            );
            return rows.map((row) => String(row.position_id));
          }),

        finalizeSettlementGroup: (input) =>
          Effect.try({
            try: () => {
              db.transaction(() => {
                const actualization = input.settlementActualization;
                if (actualization) {
                  // Actualization revises the booked figure in place: the
                  // original close time stands (COALESCE), the EXIT event
                  // residual + adjustment event are rewritten below.
                  runOne(
                    db,
                    "UPDATE positions SET closed_at = COALESCE(closed_at, ?), realized_pnl_usd = ?, realized_pnl_sol = ?, settlement_direct_leg_proceeds_usd = COALESCE(?, settlement_direct_leg_proceeds_usd), close_pending_verification_at = NULL WHERE position_id = ?",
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
                    "UPDATE positions SET closed_at = COALESCE(closed_at, ?), realized_pnl_usd = ?, realized_pnl_sol = ?, settlement_direct_leg_proceeds_usd = COALESCE(?, settlement_direct_leg_proceeds_usd), close_pending_verification_at = NULL WHERE position_id = ?",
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
                for (const jobId of input.jobIds) {
                  runOne(
                    db,
                    "UPDATE settlement_jobs SET finalized_at = ?, realized_pnl_usd = ? WHERE id = ?",
                    input.finalizedAt,
                    input.realizedPnlUsd,
                    jobId,
                  );
                }
              })();
            },
            catch: (error) =>
              new Error(
                `finalizeSettlementGroup failed: ${error instanceof Error ? error.message : String(error)}`,
              ),
          }),

        savePositionEvent: (event) =>
          tryDb(() => {
            runOne(
              db,
              `INSERT INTO position_events (
                id, pool_address, position_pubkey, position_id, event,
                value_usd, fees_usd, price, metadata, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              event.id,
              event.poolAddress,
              event.positionPubKey,
              event.positionId,
              event.event,
              event.valueUsd,
              event.feesUsd,
              event.price,
              event.metadata != null ? serializeJson(event.metadata) : null,
              event.createdAt,
            );
          }),

        getPositionEvents: (poolAddress, limit) =>
          tryDb(() => {
            const rows = queryAll<DbRow>(
              db,
              `SELECT * FROM position_events
               WHERE pool_address = ?
               ORDER BY created_at ASC, rowid ASC
               ${limit != null ? "LIMIT ?" : ""}`,
              ...(limit != null ? [poolAddress, limit] : [poolAddress]),
            );
            return rows.map(rowToPositionEvent);
          }),

        // AX-PERF: per-position projection (position_id index) — callers that
        // sum one position's REBALANCE costs no longer read the pool's whole
        // event history.
        getPositionEventsByPosition: (positionId) =>
          tryDb(() => {
            const rows = queryAll<DbRow>(
              db,
              `SELECT * FROM position_events
               WHERE position_id = ?
               ORDER BY created_at ASC, rowid ASC`,
              positionId,
            );
            return rows.map(rowToPositionEvent);
          }),

        getLatestSnapshotPrice: (poolAddress) =>
          Effect.try({
            try: () => {
              const row = queryOne<{ current_price: number }>(
                db,
                `SELECT current_price FROM pool_snapshots
                 WHERE pool_address = ?
                 ORDER BY timestamp DESC LIMIT 1`,
                poolAddress,
              );
              return row ? Number(row.current_price) : null;
            },
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),

        getLatestSnapshot: (poolAddress) =>
          Effect.try({
            try: () => {
              const row = queryOne<DbRow>(
                db,
                `SELECT * FROM pool_snapshots
                 WHERE pool_address = ?
                 ORDER BY timestamp DESC LIMIT 1`,
                poolAddress,
              );
              return row ? rowToSnapshot(row) : null;
            },
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),

        // AX-PERF scalar projection for the degraded fallback: one row, no
        // bin_array_json decode (see DbApi.getLightSnapshots). Typed errors
        // (not defects) so the fallback's catch can return null when SQLite
        // fails instead of aborting the degraded exit context.
        getLatestLightSnapshot: (poolAddress) =>
          Effect.try({
            try: () => {
              const row = queryOne<DbRow>(
                db,
                `SELECT pool_address, timestamp, active_bin_id, tvl_usd, volume_24h_usd,
                        fees_24h_usd, apr, current_price, bin_step,
                        token_x_symbol, token_y_symbol, stats_source,
                        token_x_mint, token_y_mint, has_farm, farm_apr_pct,
                        fee_tvl_ratio_30m, fee_tvl_ratio_1h, fee_tvl_ratio_2h, fee_tvl_ratio_4h,
                        fee_tvl_ratio_12h, fee_tvl_ratio_24h,
                        base_fee_pct, bin_utilization, reserves_known, venue
                 FROM pool_snapshots
                 WHERE pool_address = ?
                 ORDER BY timestamp DESC LIMIT 1`,
                poolAddress,
              );
              return row ? rowToSnapshot(row, true) : null;
            },
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),

        updatePositionValue: (positionId, currentValueUsd, highestValueUsd) =>
          tryDb(() => {
            if (highestValueUsd !== undefined) {
              runOne(
                db,
                "UPDATE positions SET current_value_usd = ?, highest_value_usd = ? WHERE position_id = ?",
                currentValueUsd,
                highestValueUsd,
                positionId,
              );
            } else {
              runOne(
                db,
                "UPDATE positions SET current_value_usd = ? WHERE position_id = ?",
                currentValueUsd,
                positionId,
              );
            }
          }),

        // AX-PERF: narrow per-cycle write — only the columns the mark
        // refresh (current/highest/fees) and range tracker (OOR) mutate.
        updatePositionCycleState: (positionId, state) =>
          tryDb(() => {
            runOne(
              db,
              `UPDATE positions SET
                 current_value_usd = ?,
                 highest_value_usd = ?,
                 cumulative_fees_claimed_usd = ?,
                 out_of_range_since = ?,
                 oor_cycle_count = ?
               WHERE position_id = ?`,
              state.currentValueUsd,
              state.highestValueUsd,
              state.cumulativeFeesClaimedUsd,
              state.outOfRangeSince,
              state.oorCycleCount,
              positionId,
            );
          }),

        saveAudit: (record) =>
          tryDb(() => {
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
          }),

        getRecentAudit: (limit) =>
          tryDb(() => {
            const rows = queryAll<DbRow>(
              db,
              "SELECT * FROM audit ORDER BY timestamp DESC LIMIT ?",
              limit,
            );
            return rows.map(rowToAudit);
          }),

        cacheBlacklist: (type, values) =>
          tryDb(() => {
            db.transaction(() => {
              runOne(db, "DELETE FROM blacklists WHERE type = ?", type);
              for (const value of values) {
                runOne(
                  db,
                  "INSERT OR IGNORE INTO blacklists (type, value) VALUES (?, ?)",
                  type,
                  value,
                );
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
                  const duplicate = queryOne<{ n: number }>(
                    db,
                    `SELECT COUNT(*) as n FROM vec_memory
                     WHERE category = ? AND pool_address IS ? AND content = ? AND expiresAt > ?`,
                    entry.category,
                    entry.poolAddress ?? null,
                    entry.content,
                    now,
                  );
                  if ((duplicate?.n ?? 0) > 0) return;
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
                      runOne(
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
                        rawDistance === undefined ||
                        rawDistance === null ||
                        Number.isNaN(rawDistance)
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
                      row.pnlUsd !== undefined && row.pnlUsd !== null
                        ? Number(row.pnlUsd)
                        : undefined,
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
                    const row = queryOne<DbRow>(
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

        pruneMemory: () =>
          hasVecMemoryTable(db)
            ? Effect.catch(
                tryDb(() => {
                  const now = Date.now();
                  const maxAgeCutoff = now - VEC_MEMORY_MAX_AGE_MS;
                  let deleted = 0;
                  // sqlite-vec doesn't support DELETE with WHERE on virtual
                  // tables directly in all versions, so select rowids and
                  // delete them in bounded chunks/transactions. Prune both
                  // expired rows and legacy rows older than the hard max age
                  // (60–90d rows otherwise hold hundreds of MB forever).
                  for (let chunk = 0; chunk < VEC_MEMORY_PRUNE_MAX_CHUNKS; chunk += 1) {
                    const rows = queryAll<{ rowid: number }>(
                      db,
                      "SELECT rowid FROM vec_memory WHERE expiresAt <= ? OR createdAt <= ? LIMIT ?",
                      now,
                      maxAgeCutoff,
                      VEC_MEMORY_PRUNE_CHUNK_SIZE,
                    );
                    if (rows.length === 0) break;
                    db.transaction(() => {
                      for (const { rowid } of rows) {
                        runOne(db, "DELETE FROM vec_memory WHERE rowid = ?", rowid);
                      }
                    })();
                    deleted += rows.length;
                    if (rows.length < VEC_MEMORY_PRUNE_CHUNK_SIZE) break;
                  }
                  // Bounded row cap: delete oldest rows beyond VEC_MEMORY_MAX_ROWS.
                  let totalRows =
                    queryOne<{ n: number }>(db, "SELECT COUNT(*) as n FROM vec_memory")?.n ?? 0;
                  for (
                    let chunk = 0;
                    chunk < VEC_MEMORY_PRUNE_MAX_CHUNKS && totalRows > VEC_MEMORY_MAX_ROWS;
                    chunk += 1
                  ) {
                    const excess = totalRows - VEC_MEMORY_MAX_ROWS;
                    const take = Math.min(VEC_MEMORY_PRUNE_CHUNK_SIZE, excess);
                    const rows = queryAll<{ rowid: number }>(
                      db,
                      "SELECT rowid FROM vec_memory ORDER BY createdAt ASC LIMIT ?",
                      take,
                    );
                    if (rows.length === 0) break;
                    db.transaction(() => {
                      for (const { rowid } of rows) {
                        runOne(db, "DELETE FROM vec_memory WHERE rowid = ?", rowid);
                      }
                    })();
                    deleted += rows.length;
                    totalRows -= rows.length;
                  }
                  return deleted;
                }),
                (e) => (isVecMemoryMissingError(e) ? Effect.succeed(0) : Effect.fail(e)),
              )
            : Effect.succeed(0),

        saveSnapshot: (snapshot) =>
          tryDb(() => {
            runOne(
              db,
              `INSERT OR REPLACE INTO pool_snapshots (
              pool_address, timestamp, active_bin_id, tvl_usd, volume_24h_usd,
              fees_24h_usd, apr, current_price, bin_step,
              token_x_symbol, token_y_symbol, bin_array_json, stats_source,
              token_x_mint, token_y_mint, has_farm, farm_apr_pct,
              fee_tvl_ratio_30m, fee_tvl_ratio_1h, fee_tvl_ratio_2h, fee_tvl_ratio_4h,
              fee_tvl_ratio_12h, fee_tvl_ratio_24h,
              base_fee_pct, bin_utilization, reserves_known, venue
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              snapshot.poolAddress,
              snapshot.timestamp,
              snapshot.activeBinId,
              snapshot.tvlUsd,
              snapshot.volume24hUsd,
              snapshot.fees24hUsd,
              snapshot.apr,
              snapshot.currentPrice,
              snapshot.binStep,
              snapshot.tokenXSymbol,
              snapshot.tokenYSymbol,
              serializeBinArray(snapshot.binArray),
              snapshot.statsSource ?? "heuristic",
              orNull(snapshot.tokenXMint),
              orNull(snapshot.tokenYMint),
              writeBooleanColumn(snapshot.hasFarm),
              orNull(snapshot.farmAprPct),
              orNull(snapshot.feeTvlRatio30m),
              orNull(snapshot.feeTvlRatio1h),
              orNull(snapshot.feeTvlRatio2h),
              orNull(snapshot.feeTvlRatio4h),
              orNull(snapshot.feeTvlRatio12h),
              orNull(snapshot.feeTvlRatio24h),
              orNull(snapshot.baseFeePct),
              orNull(snapshot.binUtilization),
              writeBooleanColumn(snapshot.reservesKnown),
              snapshotVenueId(snapshot),
            );
          }),

        getSnapshots: (poolAddress, startMs, endMs) =>
          tryDb(() => {
            const rows = queryAll<DbRow>(
              db,
              `SELECT * FROM pool_snapshots
               WHERE pool_address = ? AND timestamp >= ? AND timestamp <= ?
               ORDER BY timestamp ASC`,
              poolAddress,
              startMs,
              endMs,
            );
            return rows.map((r) => rowToSnapshot(r));
          }),

        saveRaydiumSnapshot: (snapshot) =>
          Effect.try({
            try: () => {
              runOne(
                db,
                `INSERT OR REPLACE INTO raydium_pool_snapshots (
                  pool_address, timestamp, protocol, venue, program_id, pool_type, pair_name,
                  token_a_mint, token_a_symbol, token_a_decimals,
                  token_b_mint, token_b_symbol, token_b_decimals,
                  tvl_usd, volume_24h_usd, fees_24h_usd,
                  fee_apr_pct, apr_pct, reward_apr_pct,
                  fee_rate, trade_fee_rate, protocol_fee_rate, fund_fee_rate,
                  tick_spacing, has_dynamic_fee, fee_on, market_id, config_id,
                  price_native, token_a_price_usd, token_b_price_usd,
                  pool_created_at_ms, pool_age_hours, pool_age_source, stats_source
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                snapshot.poolAddress,
                snapshot.timestamp,
                snapshot.protocol,
                snapshot.venue,
                snapshot.programId,
                snapshot.poolType,
                snapshot.pairName,
                snapshot.tokenA.mint,
                snapshot.tokenA.symbol,
                snapshot.tokenA.decimals,
                snapshot.tokenB.mint,
                snapshot.tokenB.symbol,
                snapshot.tokenB.decimals,
                snapshot.tvlUsd,
                snapshot.volume24hUsd,
                snapshot.fees24hUsd,
                orNull(snapshot.feeAprPct),
                orNull(snapshot.aprPct),
                orNull(snapshot.rewardAprPct),
                orNull(snapshot.feeRate),
                orNull(snapshot.tradeFeeRate),
                orNull(snapshot.protocolFeeRate),
                orNull(snapshot.fundFeeRate),
                orNull(snapshot.tickSpacing),
                writeBooleanColumn(snapshot.hasDynamicFee),
                orNull(snapshot.feeOn),
                orNull(snapshot.marketId),
                orNull(snapshot.configId),
                orNull(snapshot.priceNative),
                orNull(snapshot.tokenAPriceUsd),
                orNull(snapshot.tokenBPriceUsd),
                orNull(snapshot.poolCreatedAtMs),
                orNull(snapshot.poolAgeHours),
                orNull(snapshot.poolAgeSource),
                snapshot.statsSource,
              );
            },
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),

        getLatestRaydiumSnapshots: (limit) =>
          Effect.try({
            try: () => {
              const boundedLimit = Math.max(0, Math.trunc(limit));
              if (boundedLimit === 0) return [];
              const rows = queryAll<DbRow>(
                db,
                `SELECT r.* FROM raydium_pool_snapshots r
                 JOIN (
                   SELECT pool_address, MAX(timestamp) AS max_ts
                   FROM raydium_pool_snapshots
                   GROUP BY pool_address
                 ) latest
                 ON r.pool_address = latest.pool_address AND r.timestamp = latest.max_ts
                 ORDER BY r.timestamp DESC, r.id DESC
                 LIMIT ?`,
                boundedLimit,
              );
              return rows.map(rowToRaydiumSnapshot);
            },
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),

        saveRaydiumPaperPosition: (position) =>
          Effect.try({
            try: () => {
              runOne(
                db,
                `INSERT INTO raydium_paper_positions (
                  position_id, pool_address, venue, pair_name,
                  token_a_mint, token_a_symbol, token_a_decimals,
                  token_b_mint, token_b_symbol, token_b_decimals,
                  entry_price_native, entry_quote_price_usd, lower_price, upper_price,
                  deposited_usd, current_value_usd, cumulative_fees_usd,
                  entry_fee_apr_pct, entry_tvl_usd, entry_fee_rate, entry_pool_age_hours,
                  opened_at, last_accrued_at, closed_at, close_reason, realized_pnl_usd
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(position_id) DO UPDATE SET
                  pool_address = excluded.pool_address,
                  venue = excluded.venue,
                  pair_name = excluded.pair_name,
                  token_a_mint = excluded.token_a_mint,
                  token_a_symbol = excluded.token_a_symbol,
                  token_a_decimals = excluded.token_a_decimals,
                  token_b_mint = excluded.token_b_mint,
                  token_b_symbol = excluded.token_b_symbol,
                  token_b_decimals = excluded.token_b_decimals,
                  entry_price_native = excluded.entry_price_native,
                  entry_quote_price_usd = excluded.entry_quote_price_usd,
                  lower_price = excluded.lower_price,
                  upper_price = excluded.upper_price,
                  deposited_usd = excluded.deposited_usd,
                  current_value_usd = excluded.current_value_usd,
                  cumulative_fees_usd = excluded.cumulative_fees_usd,
                  entry_fee_apr_pct = excluded.entry_fee_apr_pct,
                  entry_tvl_usd = excluded.entry_tvl_usd,
                  entry_fee_rate = excluded.entry_fee_rate,
                  entry_pool_age_hours = excluded.entry_pool_age_hours,
                  opened_at = excluded.opened_at,
                  last_accrued_at = excluded.last_accrued_at,
                  closed_at = excluded.closed_at,
                  close_reason = excluded.close_reason,
                  realized_pnl_usd = excluded.realized_pnl_usd`,
                position.positionId,
                position.poolAddress,
                position.venue,
                position.pairName,
                position.tokenAMint,
                position.tokenASymbol,
                position.tokenADecimals,
                position.tokenBMint,
                position.tokenBSymbol,
                position.tokenBDecimals,
                position.entryPriceNative,
                orNull(position.entryQuotePriceUsd),
                position.lowerPrice,
                position.upperPrice,
                position.depositedUsd,
                position.currentValueUsd,
                position.cumulativeFeesUsd,
                orNull(position.entryFeeAprPct),
                position.entryTvlUsd,
                orNull(position.entryFeeRate),
                orNull(position.entryPoolAgeHours),
                position.openedAt,
                position.lastAccruedAt,
                orNull(position.closedAt),
                orNull(position.closeReason),
                orNull(position.realizedPnlUsd),
              );
            },
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),

        getRaydiumPaperPositions: () =>
          Effect.try({
            try: () =>
              queryAll<DbRow>(
                db,
                "SELECT * FROM raydium_paper_positions ORDER BY opened_at DESC, position_id ASC",
              ).map(rowToRaydiumPaperPosition),
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),

        saveOrcaPaperPosition: (position) =>
          Effect.try({
            try: () => {
              runOne(
                db,
                `INSERT INTO orca_paper_positions (
                  position_id, pool_address, venue, pair_name,
                  token_x_mint, token_x_symbol, token_x_decimals,
                  token_y_mint, token_y_symbol, token_y_decimals,
                  entry_price_native, entry_quote_price_usd,
                  entry_tick, lower_tick, upper_tick, tick_spacing,
                  lower_price, upper_price,
                  deposited_usd, current_value_usd, cumulative_fees_usd,
                  entry_fee_apr_pct, entry_tvl_usd, entry_fee_rate_ppm, entry_pool_age_hours,
                  opened_at, last_accrued_at, closed_at, close_reason, realized_pnl_usd
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(position_id) DO UPDATE SET
                  pool_address = excluded.pool_address,
                  venue = excluded.venue,
                  pair_name = excluded.pair_name,
                  token_x_mint = excluded.token_x_mint,
                  token_x_symbol = excluded.token_x_symbol,
                  token_x_decimals = excluded.token_x_decimals,
                  token_y_mint = excluded.token_y_mint,
                  token_y_symbol = excluded.token_y_symbol,
                  token_y_decimals = excluded.token_y_decimals,
                  entry_price_native = excluded.entry_price_native,
                  entry_quote_price_usd = excluded.entry_quote_price_usd,
                  entry_tick = excluded.entry_tick,
                  lower_tick = excluded.lower_tick,
                  upper_tick = excluded.upper_tick,
                  tick_spacing = excluded.tick_spacing,
                  lower_price = excluded.lower_price,
                  upper_price = excluded.upper_price,
                  deposited_usd = excluded.deposited_usd,
                  current_value_usd = excluded.current_value_usd,
                  cumulative_fees_usd = excluded.cumulative_fees_usd,
                  entry_fee_apr_pct = excluded.entry_fee_apr_pct,
                  entry_tvl_usd = excluded.entry_tvl_usd,
                  entry_fee_rate_ppm = excluded.entry_fee_rate_ppm,
                  entry_pool_age_hours = excluded.entry_pool_age_hours,
                  opened_at = excluded.opened_at,
                  last_accrued_at = excluded.last_accrued_at,
                  closed_at = excluded.closed_at,
                  close_reason = excluded.close_reason,
                  realized_pnl_usd = excluded.realized_pnl_usd`,
                position.positionId,
                position.poolAddress,
                position.venue,
                position.pairName,
                position.tokenXMint,
                orNull(position.tokenXSymbol),
                orNull(position.tokenXDecimals),
                position.tokenYMint,
                orNull(position.tokenYSymbol),
                orNull(position.tokenYDecimals),
                position.entryPriceNative,
                orNull(position.entryQuotePriceUsd),
                orNull(position.entryTick),
                orNull(position.lowerTick),
                orNull(position.upperTick),
                orNull(position.tickSpacing),
                position.lowerPrice,
                position.upperPrice,
                position.depositedUsd,
                position.currentValueUsd,
                position.cumulativeFeesUsd,
                orNull(position.entryFeeAprPct),
                position.entryTvlUsd,
                orNull(position.entryFeeRatePpm),
                orNull(position.entryPoolAgeHours),
                position.openedAt,
                position.lastAccruedAt,
                orNull(position.closedAt),
                orNull(position.closeReason),
                orNull(position.realizedPnlUsd),
              );
            },
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),

        getOrcaPaperPositions: () =>
          Effect.try({
            try: () =>
              queryAll<DbRow>(
                db,
                "SELECT * FROM orca_paper_positions ORDER BY opened_at DESC, position_id ASC",
              ).map(rowToOrcaPaperPosition),
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),

        // AX-PERF: scalar projection — no bin_array_json column, no per-row
        // JSON/BigInt bin parsing. binArray is synthesized light (see
        // DbApi.getLightSnapshots contract).
        getLightSnapshots: (poolAddress, startMs, endMs) =>
          tryDb(() => {
            const rows = queryAll<DbRow>(
              db,
              `SELECT pool_address, timestamp, active_bin_id, tvl_usd, volume_24h_usd,
                      fees_24h_usd, apr, current_price, bin_step,
                      token_x_symbol, token_y_symbol, stats_source,
                      token_x_mint, token_y_mint, has_farm, farm_apr_pct,
                      fee_tvl_ratio_30m, fee_tvl_ratio_1h, fee_tvl_ratio_2h, fee_tvl_ratio_4h,
                      fee_tvl_ratio_12h, fee_tvl_ratio_24h,
                      base_fee_pct, bin_utilization, reserves_known, venue
               FROM pool_snapshots
               WHERE pool_address = ? AND timestamp >= ? AND timestamp <= ?
               ORDER BY timestamp ASC`,
              poolAddress,
              startMs,
              endMs,
            );
            return rows.map((r) => rowToSnapshot(r, true));
          }),

        // R20 anchor projection: oldest row in the window + newest N rows in
        // ONE bounded query. Callers that only need price drift / ~24h change /
        // W15 drain stop scanning the full 26h light history.
        getSnapshotPriceAnchors: (poolAddress, startMs, endMs, recentLimit = 2) =>
          Effect.try({
            try: () => {
              const recent = Math.max(1, Math.min(64, Math.floor(recentLimit)));
              const rows = queryAll<DbRow>(
                db,
                `SELECT * FROM (
                   SELECT pool_address, timestamp, active_bin_id, tvl_usd, volume_24h_usd,
                          fees_24h_usd, apr, current_price, bin_step,
                          token_x_symbol, token_y_symbol, stats_source,
                          token_x_mint, token_y_mint, has_farm, farm_apr_pct,
                          fee_tvl_ratio_30m, fee_tvl_ratio_1h, fee_tvl_ratio_2h, fee_tvl_ratio_4h,
                          fee_tvl_ratio_12h, fee_tvl_ratio_24h,
                          base_fee_pct, bin_utilization, reserves_known, venue
                   FROM pool_snapshots
                   WHERE pool_address = ? AND timestamp >= ? AND timestamp <= ?
                   ORDER BY timestamp ASC LIMIT 1
                 )
                 UNION ALL
                 SELECT * FROM (
                   SELECT pool_address, timestamp, active_bin_id, tvl_usd, volume_24h_usd,
                          fees_24h_usd, apr, current_price, bin_step,
                          token_x_symbol, token_y_symbol, stats_source,
                          token_x_mint, token_y_mint, has_farm, farm_apr_pct,
                          fee_tvl_ratio_30m, fee_tvl_ratio_1h, fee_tvl_ratio_2h, fee_tvl_ratio_4h,
                          fee_tvl_ratio_12h, fee_tvl_ratio_24h,
                          base_fee_pct, bin_utilization, reserves_known, venue
                   FROM pool_snapshots
                   WHERE pool_address = ? AND timestamp >= ? AND timestamp <= ?
                   ORDER BY timestamp DESC LIMIT ?
                 )
                 ORDER BY timestamp ASC`,
                poolAddress,
                startMs,
                endMs,
                poolAddress,
                startMs,
                endMs,
                recent,
              );
              // A short history can return the same row from both branches.
              const byTimestamp = new Map<number, PoolSnapshot>();
              for (const row of rows) {
                const snapshot = rowToSnapshot(row, true);
                byTimestamp.set(snapshot.timestamp, snapshot);
              }
              return [...byTimestamp.values()].sort((a, b) => a.timestamp - b.timestamp);
            },
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),

        existsSnapshotInBinRange: (poolAddress, sinceMs, untilMs, lowerBinId, upperBinId) =>
          tryDb(() => {
            const row = queryOne<DbRow>(
              db,
              `SELECT 1 AS found FROM pool_snapshots
               WHERE pool_address = ? AND timestamp >= ? AND timestamp <= ?
                 AND active_bin_id >= ? AND active_bin_id <= ?
               LIMIT 1`,
              poolAddress,
              sinceMs,
              untilMs,
              lowerBinId,
              upperBinId,
            );
            return row != null;
          }),

        getSnapshotPools: () =>
          tryDb(() => {
            const rows = queryAll<{ pool_address: string }>(
              db,
              "SELECT DISTINCT pool_address FROM pool_snapshots ORDER BY pool_address",
            );
            return rows.map((r) => r.pool_address);
          }),

        getSnapshotCount: (poolAddress) =>
          tryDb(() => {
            const row = queryOne<{ n: number }>(
              db,
              "SELECT COUNT(*) as n FROM pool_snapshots WHERE pool_address = ?",
              poolAddress,
            );
            return row?.n ?? 0;
          }),

        pruneSnapshots: (olderThanMs) =>
          Effect.try({
            try: () => {
              const poolChanges = deleteChunkedByRowid(db, "pool_snapshots", "timestamp < ?", [
                olderThanMs,
              ]);
              const raydiumChanges = deleteChunkedByRowid(
                db,
                "raydium_pool_snapshots",
                "timestamp < ?",
                [olderThanMs],
              );
              return poolChanges + raydiumChanges;
            },
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),

        pruneAudit: (olderThanMs) =>
          tryDb(() => deleteChunkedByRowid(db, "audit", "timestamp < ?", [olderThanMs])),

        pruneSignalSnapshots: (olderThanMs) =>
          tryDb(() => deleteChunkedByRowid(db, "signal_snapshots", "timestamp < ?", [olderThanMs])),

        runLifecycleMaintenance: () =>
          tryDb(() => {
            runDbLifecycleMaintenance(db);
          }),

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
          Effect.try({
            try: () => {
              return runOne(
                db,
                `UPDATE systemone_verdicts
                 SET position_id = ?, ladder_pair_id = COALESCE(?, ladder_pair_id)
                 WHERE id = ? AND position_id IS NULL`,
                input.positionId,
                input.ladderPairId ?? null,
                input.verdictId,
              );
            },
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),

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

        getSystemOneDailyStats: (sinceMs) =>
          Effect.try({
            try: () => {
              const row = queryOne<{ calls: number | null; spend: number | null }>(
                db,
                `WITH reservations AS (
                   SELECT request_id AS rid, estimated_cost_usd AS cost
                   FROM systemone_budget_reservations
                   WHERE reserved_at_ms >= ?
                 ),
                 verdicts AS (
                   SELECT COALESCE(request_id, 'verdict:' || id) AS rid,
                          estimated_cost_usd AS cost
                   FROM systemone_verdicts
                   WHERE COALESCE(budget_reserved_at_ms, timestamp) >= ?
                     AND from_cache = 0 AND provider_attempted = 1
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
                sinceMs,
                sinceMs,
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
              runOne(
                db,
                `DELETE FROM systemone_budget_reservations WHERE request_id = ?`,
                requestId,
              );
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

        getMetadataByPrefix: (prefix) =>
          tryDb(() => {
            const rows = queryAll<{ key: string; value: string }>(
              db,
              "SELECT key, value FROM metadata WHERE key LIKE ?",
              `${prefix}%`,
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

        insertProposal: (proposal, maxQueueSize, staleMs = 1_800_000) =>
          Effect.try({
            try: (): EnqueueProposalResult => {
              const now = proposal.proposedAt;
              let result: EnqueueProposalResult = { status: "enqueued" };
              db.transaction(() => {
                // Idempotency race: a concurrent retry with the same client
                // id may have landed between the caller's existence check
                // and this insert — report the stored row, never defect.
                result = insertProposalInTransaction(db, proposal, maxQueueSize, staleMs, now);
              })();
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

        deleteProposal: (proposalId) =>
          Effect.try({
            try: () => {
              // Atomic: a concurrent enqueue can reuse the id between two
              // separate deletes, and the second delete would then strip the
              // NEW proposal's attribution instead of the old one's.
              db.transaction(() => {
                runOne(db, "DELETE FROM proposals WHERE proposal_id = ?", proposalId);
                runOne(db, "DELETE FROM metadata WHERE key = ?", proposalAgentMetaKey(proposalId));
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
              "UPDATE proposals SET status = 'rejected' WHERE status = 'approved' AND (expires_at < ? OR proposed_at + ? < ?)",
              now,
              staleMs,
              now,
            );
            cleanupOrphanProposalAgents(db);
          }),

        saveFeeClaim: (claim) =>
          tryDb(() => {
            runOne(
              db,
              `INSERT INTO fee_claims (
                id, pool_address, position_pubkey, fee_x, fee_y,
                platform_fee_x, platform_fee_y, net_fee_x, net_fee_y,
                operator_fee_x, operator_fee_y,
                tx_signature, fee_transfer_tx_signature, reported_to_api, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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

        saveSignalSnapshot: (snapshot) =>
          tryDb(() => {
            const result =
              // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
              (
                db.run as (
                  sql: string,
                  ...params: unknown[]
                ) => { lastInsertRowid: number | bigint }
              )(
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
                `INSERT OR REPLACE INTO pool_cooldowns (pool_address, cooldown_until, reason, consecutive_oor_exits)
                 VALUES (?, ?, ?, ?)`,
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
              return row === null ? null : rowToTokenCandidate(row);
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
              ).map(rowToTokenCandidate),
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
                status = excluded.status,
                amount_atomic = excluded.amount_atomic,
                tx_signature = excluded.tx_signature,
                error = excluded.error,
                updated_at = excluded.updated_at`,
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
              const row = queryOne<DbRow>(
                db,
                "SELECT * FROM execution_operations WHERE id = ?",
                id,
              );
              return row === null ? null : rowToExecutionOperation(row);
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
              ).map(rowToExecutionOperation),
            // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
            catch: (error) => error as Error,
          }),

        saveSettlementJob: (job) =>
          // Effect.try (not sync): a SQLite write throw must surface as a
          // typed failure so callers' Effect.catch handles it — sync defects
          // bypass typed catches (e.g. the settlement persist warn).
          Effect.try({
            try: () =>
              runOne(
                db,
                `INSERT INTO settlement_jobs (
                id, wallet_address, agent_instance_id, position_id, pool_address,
                token_mint, amount_atomic, destination_asset, status, attempts,
                next_retry_at, tx_signature, confirmed_output_atomic, output_usd,
                execution_cost_usd, finalized_at, realized_pnl_usd,
                chunk_remainder_atomic, expires_at, error, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                wallet_address = excluded.wallet_address,
                agent_instance_id = excluded.agent_instance_id,
                position_id = excluded.position_id,
                pool_address = excluded.pool_address,
                token_mint = excluded.token_mint,
                amount_atomic = excluded.amount_atomic,
                destination_asset = excluded.destination_asset,
                status = excluded.status,
                attempts = excluded.attempts,
                next_retry_at = excluded.next_retry_at,
                tx_signature = excluded.tx_signature,
                confirmed_output_atomic = excluded.confirmed_output_atomic,
                output_usd = excluded.output_usd,
                execution_cost_usd = excluded.execution_cost_usd,
                finalized_at = excluded.finalized_at,
                realized_pnl_usd = excluded.realized_pnl_usd,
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
              WHERE settlement_jobs.status != 'confirmed'
                 OR excluded.status = 'confirmed'
                 OR settlement_jobs.output_usd IS NULL`,
                job.id,
                job.walletAddress,
                job.agentInstanceId,
                job.positionId,
                job.poolAddress,
                job.tokenMint,
                job.amountAtomic,
                job.destinationAsset,
                job.status,
                job.attempts,
                job.nextRetryAt,
                job.txSignature,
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
              ),
            // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
            catch: (error) => error as Error,
          }),

        getSettlementJob: (id) =>
          Effect.try({
            try: () => {
              const row = queryOne<DbRow>(db, "SELECT * FROM settlement_jobs WHERE id = ?", id);
              return row === null ? null : rowToSettlementJob(row);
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
              ).map(rowToSettlementJob),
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
                resolved_at = excluded.resolved_at`,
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

        closeCleanly: () =>
          Effect.sync(() => {
            if (dbClosed) return;
            dbClosed = true;
            try {
              db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
            } catch {
              // Best-effort checkpoint before close.
            }
            try {
              db.close();
            } catch {
              // Best-effort close; process is exiting.
            }
          }),
      };

      return api;
    }),
  );

function parseTokenCandidateState(value: string): TokenCandidateState {
  switch (value) {
    case "discovered":
    case "observing":
    case "eligible":
    case "entered":
    case "cooling_down":
    case "rejected":
      return value;
    default:
      throw new PersistenceContractError({
        entity: "token_candidate",
        field: "state",
        value,
      });
  }
}

function parseExecutionOperationType(value: string): ExecutionOperationType {
  switch (value) {
    case "entry":
    case "exit":
    case "rollback":
    case "settlement":
      return value;
    default:
      throw new PersistenceContractError({
        entity: "execution_operation",
        field: "operation_type",
        value,
      });
  }
}

function parseExecutionOperationStatus(value: string): ExecutionOperationStatus {
  switch (value) {
    case "planned":
    case "prepared":
    case "submitted":
    case "confirmed":
    case "retryable":
    case "failed":
      return value;
    default:
      throw new PersistenceContractError({
        entity: "execution_operation",
        field: "status",
        value,
      });
  }
}

function parseSettlementJobStatus(value: string): SettlementJobStatus {
  switch (value) {
    case "pending":
    case "prepared":
    case "submitted":
    case "confirmed":
    case "retryable":
    case "terminal":
      return value;
    default:
      throw new PersistenceContractError({
        entity: "settlement_job",
        field: "status",
        value,
      });
  }
}

function parseSettlementAsset(value: string): SettlementAsset {
  if (value === "SOL") return value;
  throw new PersistenceContractError({
    entity: "settlement_job",
    field: "destination_asset",
    value,
  });
}

function rowToTokenCandidate(row: DbRow): TokenCandidateRecord {
  return {
    id: String(row.id),
    walletAddress: String(row.wallet_address),
    agentInstanceId: String(row.agent_instance_id),
    poolAddress: String(row.pool_address),
    tokenMint: String(row.token_mint),
    state: parseTokenCandidateState(String(row.state)),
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

function rowToExecutionOperation(row: DbRow): ExecutionOperationRecord {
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
    operationType: parseExecutionOperationType(String(row.operation_type)),
    status: parseExecutionOperationStatus(String(row.status)),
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

function rowToSettlementJob(row: DbRow): SettlementJobRecord {
  return {
    id: String(row.id),
    walletAddress: String(row.wallet_address),
    agentInstanceId: String(row.agent_instance_id),
    positionId: String(row.position_id),
    poolAddress: String(row.pool_address),
    tokenMint: String(row.token_mint),
    amountAtomic: String(row.amount_atomic),
    destinationAsset: parseSettlementAsset(String(row.destination_asset)),
    status: parseSettlementJobStatus(String(row.status)),
    attempts: Number(row.attempts),
    nextRetryAt: row.next_retry_at === null ? null : Number(row.next_retry_at),
    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
    txSignature: row.tx_signature === null ? null : String(row.tx_signature as unknown),
    confirmedOutputAtomic:
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      row.confirmed_output_atomic == null ? null : String(row.confirmed_output_atomic as unknown),
    outputUsd: row.output_usd == null ? null : Number(row.output_usd),
    executionCostUsd: row.execution_cost_usd == null ? null : Number(row.execution_cost_usd),
    finalizedAt: row.finalized_at == null ? null : Number(row.finalized_at),
    realizedPnlUsd: row.realized_pnl_usd == null ? null : Number(row.realized_pnl_usd),
    ...(row.chunk_remainder_atomic != null
      ? { chunkRemainderAtomic: String(row.chunk_remainder_atomic) }
      : undefined),
    expiresAt: Number(row.expires_at),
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

/** Numeric column with a fallback for NULL/absent — mirrors `Number(row.x ?? fallback)`. */
function numberColumn(value: SqlValue | undefined, fallback: number): number {
  return Number(value ?? fallback);
}

/** Nullable numeric column — NULL/absent stays null, anything else is Number(). */
function nullableNumberColumn(value: SqlValue | undefined): number | null {
  return value != null ? Number(value) : null;
}

/** Text column with a fallback for NULL/absent — mirrors `String(row.x ?? fallback)`. */
function textColumn(value: SqlValue | undefined, fallback: string): string {
  // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
  return String((value ?? fallback) as unknown);
}

/** Nullable text column — NULL/absent stays null, anything else is String(). */
function nullableTextColumn(value: SqlValue | undefined): string | null {
  // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
  return value != null ? String(value as unknown) : null;
}

/** Text column kept only when truthy ("" collapses to null) — the legacy
 *  position_pubkey read, shared with position-event rows. */
function presentTextColumn(value: SqlValue | undefined): string | null {
  // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
  return value ? String(value as unknown) : null;
}

/** Nullable 0/1 boolean column — NULL/absent stays null, nonzero is true. */
function nullableBooleanColumn(value: SqlValue | undefined): boolean | null {
  return value != null ? value !== 0 : null;
}

/** Write-side null normalizer: undefined → null (keeps writers branch-free). */
function orNull<T>(value: T | null | undefined): T | null {
  return value ?? null;
}

/** Write-side boolean column: null stays null, else 1/0. */
function writeBooleanColumn(value: boolean | null | undefined): number | null {
  if (value == null) return null;
  return value ? 1 : 0;
}

/**
 * Narrow a stored venue id to the registry union. Absent/NULL/empty is a
 * legacy row and reads as "meteora-dlmm" (the historical sole venue); any
 * unrecognized stored value fails closed instead of pretending to be DLMM.
 */
function parseVenueId(value: SqlValue | undefined): VenueId {
  if (value == null || value === "") return "meteora-dlmm";
  switch (value) {
    case "meteora-dlmm":
    case "meteora-damm-v2":
    case "raydium-amm-v4":
    case "raydium-cpmm":
    case "raydium-clmm":
    case "orca-whirlpool":
      return value;
    default:
      throw new Error(`Unknown venue id in database: ${String(value)}`);
  }
}

function rowToPosition(row: DbRow): PositionRecord {
  return {
    positionId: String(row.position_id),
    poolAddress: String(row.pool_address),
    positionPubKey: presentTextColumn(row.position_pubkey),
    depositedUsd: numberColumn(row.deposited_usd, 0),
    currentValueUsd: numberColumn(row.current_value_usd, 0),
    tokenXSymbol: textColumn(row.token_x_symbol, ""),
    tokenYSymbol: textColumn(row.token_y_symbol, ""),
    tokenXMint: nullableTextColumn(row.token_x_mint),
    tokenYMint: nullableTextColumn(row.token_y_mint),
    activeBinId: numberColumn(row.active_bin_id, 0),
    lowerBinId: numberColumn(row.lower_bin_id, 0),
    upperBinId: numberColumn(row.upper_bin_id, 0),
    timestamp: numberColumn(row.timestamp, 0),
    outOfRangeSince: nullableNumberColumn(row.out_of_range_since),
    oorCycleCount: numberColumn(row.oor_cycle_count, 0),
    lastFeeClaimAt: numberColumn(row.last_fee_claim_at, 0),
    trailingStopThreshold: nullableNumberColumn(row.trailing_stop_threshold),
    highestValueUsd: nullableNumberColumn(row.highest_value_usd),
    lastRebalanceAt: numberColumn(row.last_rebalance_at, 0),
    paperExitedAt: nullableNumberColumn(row.paper_exited_at),
    entrySignalTimestamp: nullableNumberColumn(row.entry_signal_timestamp),
    entrySignalSnapshotId: nullableNumberColumn(row.entry_signal_snapshot_id),
    entryPriceUsd: nullableNumberColumn(row.entry_price_usd),
    entryAmountXUsd: nullableNumberColumn(row.entry_amount_x_usd),
    entryAmountYUsd: nullableNumberColumn(row.entry_amount_y_usd),
    cumulativeFeesClaimedUsd: numberColumn(row.cumulative_fees_claimed_usd, 0),
    cumulativeRewardsClaimedUsd: numberColumn(row.cumulative_rewards_claimed_usd, 0),
    closedAt: nullableNumberColumn(row.closed_at),
    realizedPnlUsd: nullableNumberColumn(row.realized_pnl_usd),
    entrySolPriceUsd: nullableNumberColumn(row.entry_sol_price_usd),
    realizedPnlSol: nullableNumberColumn(row.realized_pnl_sol),
    positionMode: nullableTextColumn(row.position_mode),
    launchRunner: nullableBooleanColumn(row.launch_runner),
    launchRunnerSteps: nullableNumberColumn(row.launch_runner_steps),
    launchRunnerAnchorPrice: nullableNumberColumn(row.launch_runner_anchor_price),
    valuationAnchorPriceUsd: nullableNumberColumn(row.valuation_anchor_price_usd),
    valuationAnchorBinId: nullableNumberColumn(row.valuation_anchor_bin_id),
    valuationAnchorValueUsd: nullableNumberColumn(row.valuation_anchor_value_usd),
    valuationAnchorQuotePriceUsd: nullableNumberColumn(row.valuation_anchor_quote_price_usd),
    entryOverheadUsd: nullableNumberColumn(row.entry_overhead_usd),
    settlementCloseSolProceedsUsd: nullableNumberColumn(row.settlement_close_sol_proceeds_usd),
    settlementDirectLegProceedsUsd: nullableNumberColumn(row.settlement_direct_leg_proceeds_usd),
    settlementDirectLegAtomicsJson: nullableTextColumn(row.settlement_direct_leg_atomics_json),
    closePendingVerificationAt: nullableNumberColumn(row.close_pending_verification_at),
    tpLadderJson: nullableTextColumn(row.tp_ladder_json),
    invalidationStopPrice: nullableNumberColumn(row.invalidation_stop_price),
    entryDistribution: nullableTextColumn(row.entry_distribution),
    redistributionAnchorBinId: nullableNumberColumn(row.redistribution_anchor_bin_id),
    venue: parseVenueId(row.venue),
    positionKind: nullableTextColumn(row.position_kind),
    nftMint: nullableTextColumn(row.nft_mint),
    nftTokenAccount: nullableTextColumn(row.nft_token_account),
    lpMint: nullableTextColumn(row.lp_mint),
    lowerTick: nullableNumberColumn(row.lower_tick),
    upperTick: nullableNumberColumn(row.upper_tick),
    tickSpacing: nullableNumberColumn(row.tick_spacing),
    liquidityAtomic: nullableTextColumn(row.liquidity_atomic),
    lockedLiquidityAtomic: nullableTextColumn(row.locked_liquidity_atomic),
    exitBlockedReason: nullableTextColumn(row.exit_blocked_reason),
  };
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

function rowToPositionEvent(row: DbRow): PositionEventRecord {
  return {
    id: String(row.id),
    poolAddress: String(row.pool_address),
    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
    positionPubKey: row.position_pubkey ? String(row.position_pubkey as unknown) : null,
    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
    positionId: row.position_id ? String(row.position_id as unknown) : null,
    // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
    event: String(row.event) as PositionEventType,
    valueUsd: row.value_usd != null ? Number(row.value_usd) : null,
    feesUsd: row.fees_usd != null ? Number(row.fees_usd) : null,
    price: row.price != null ? Number(row.price) : null,
    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
    metadata: row.metadata != null ? String(row.metadata as unknown) : null,
    createdAt: Number(row.created_at ?? 0),
  };
}

// Narrow the TEXT column back to the stats-source union. Anything outside the
// known members (legacy NULL, an unexpected literal) is treated as the
// conservative, fail-closed "heuristic" — never silently upgraded to "datapi",
// so an unknown provenance keeps the measured-fee-rate gate disabled on replay.
function parseStatsSource(value: string): "datapi" | "geckoterminal" | "heuristic" {
  if (value === "datapi" || value === "geckoterminal" || value === "heuristic") return value;
  return "heuristic";
}

/** Snapshot venue identity (migration v42); omitted normalizes to DLMM. */
function snapshotVenueId(snapshot: PoolSnapshot): VenueId {
  return parseVenueId(snapshot.venue ?? undefined);
}

function parseRaydiumVenue(value: SqlValue | undefined): RaydiumVenue {
  // SAFETY: every row is written from a validated RaydiumPoolSnapshot venue;
  // legacy/malformed values cannot reach this dedicated table.
  return String(value ?? "raydium-clmm") as RaydiumVenue;
}

function rowToRaydiumSnapshot(row: DbRow): RaydiumPoolSnapshot {
  return {
    poolAddress: textColumn(row.pool_address, ""),
    timestamp: numberColumn(row.timestamp, 0),
    // SAFETY: the dedicated table is only written with protocol "raydium".
    protocol: String(row.protocol ?? "raydium") as "raydium",
    venue: parseRaydiumVenue(row.venue),
    programId: textColumn(row.program_id, ""),
    poolType: textColumn(row.pool_type, ""),
    pairName: textColumn(row.pair_name, ""),
    tokenA: {
      mint: textColumn(row.token_a_mint, ""),
      symbol: textColumn(row.token_a_symbol, ""),
      decimals: numberColumn(row.token_a_decimals, 0),
    },
    tokenB: {
      mint: textColumn(row.token_b_mint, ""),
      symbol: textColumn(row.token_b_symbol, ""),
      decimals: numberColumn(row.token_b_decimals, 0),
    },
    tvlUsd: numberColumn(row.tvl_usd, 0),
    volume24hUsd: numberColumn(row.volume_24h_usd, 0),
    fees24hUsd: numberColumn(row.fees_24h_usd, 0),
    feeAprPct: nullableNumberColumn(row.fee_apr_pct),
    aprPct: nullableNumberColumn(row.apr_pct),
    rewardAprPct: nullableNumberColumn(row.reward_apr_pct),
    feeRate: nullableNumberColumn(row.fee_rate),
    tradeFeeRate: nullableNumberColumn(row.trade_fee_rate),
    protocolFeeRate: nullableNumberColumn(row.protocol_fee_rate),
    fundFeeRate: nullableNumberColumn(row.fund_fee_rate),
    tickSpacing: nullableNumberColumn(row.tick_spacing),
    hasDynamicFee: nullableBooleanColumn(row.has_dynamic_fee),
    feeOn: nullableTextColumn(row.fee_on),
    marketId: nullableTextColumn(row.market_id),
    configId: nullableTextColumn(row.config_id),
    priceNative: nullableNumberColumn(row.price_native),
    tokenAPriceUsd: nullableNumberColumn(row.token_a_price_usd),
    tokenBPriceUsd: nullableNumberColumn(row.token_b_price_usd),
    poolCreatedAtMs: nullableNumberColumn(row.pool_created_at_ms),
    poolAgeHours: nullableNumberColumn(row.pool_age_hours),
    poolAgeSource: nullableTextColumn(row.pool_age_source),
    statsSource: textColumn(row.stats_source, "raydium-api-v3"),
  };
}

/**
 * Read persisted Raydium snapshots directly from an existing SQLite file
 * WITHOUT migrations, WAL switching, chmod, or any write. Used by the CLI
 * `--stored` path. A missing table (pre-v41 database) returns [].
 */
function readLatestRaydiumSnapshotsFromDb(
  db: Database,
  options: { readonly limit?: number; readonly poolAddress?: string },
): ReadonlyArray<RaydiumPoolSnapshot> {
  const table = queryOne<{ name: string }>(
    db,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'raydium_pool_snapshots'",
  );
  if (table === null) return [];
  if (options.poolAddress !== undefined) {
    const row = queryOne<DbRow>(
      db,
      `SELECT * FROM raydium_pool_snapshots
       WHERE pool_address = ?
       ORDER BY timestamp DESC, id DESC
       LIMIT 1`,
      options.poolAddress,
    );
    return row === null ? [] : [rowToRaydiumSnapshot(row)];
  }
  const boundedLimit = Math.max(0, Math.trunc(options.limit ?? 100));
  if (boundedLimit === 0) return [];
  const rows = queryAll<DbRow>(
    db,
    `SELECT r.* FROM raydium_pool_snapshots r
     JOIN (
       SELECT pool_address, MAX(timestamp) AS max_ts
       FROM raydium_pool_snapshots
       GROUP BY pool_address
     ) latest
     ON r.pool_address = latest.pool_address AND r.timestamp = latest.max_ts
     ORDER BY r.timestamp DESC, r.id DESC
     LIMIT ?`,
    boundedLimit,
  );
  return rows.map(rowToRaydiumSnapshot);
}

export function readLatestRaydiumSnapshotsReadOnly(
  dbPath: string,
  options: { readonly limit?: number; readonly poolAddress?: string } = {},
): ReadonlyArray<RaydiumPoolSnapshot> {
  // Match the writer's SQLite library before opening a WAL database read-only;
  // Bun's bundled SQLite cannot reliably open WAL files written by the custom
  // extension-capable library selected by setupCustomSQLite().
  setupCustomSQLite();
  // A WAL-mode DB whose writer closed can intermittently refuse a readonly
  // connection/read on macOS ("unable to open database file") when the -shm
  // sidecar is absent. Fall back to a plain read-only *query* connection
  // (never writes) only when the file exists; legacy/readonly paths keep the
  // strict readonly behavior.
  try {
    const db = new Database(dbPath, { readonly: true });
    try {
      return readLatestRaydiumSnapshotsFromDb(db, options);
    } finally {
      db.close();
    }
  } catch (err) {
    if (!existsSync(dbPath)) throw err;
    const db = new Database(dbPath);
    try {
      return readLatestRaydiumSnapshotsFromDb(db, options);
    } finally {
      db.close();
    }
  }
}

function rowToRaydiumPaperPosition(row: DbRow): RaydiumPaperPositionRecord {
  return {
    positionId: textColumn(row.position_id, ""),
    poolAddress: textColumn(row.pool_address, ""),
    venue: parseRaydiumVenue(row.venue),
    pairName: textColumn(row.pair_name, ""),
    tokenAMint: textColumn(row.token_a_mint, ""),
    tokenASymbol: textColumn(row.token_a_symbol, ""),
    tokenADecimals: numberColumn(row.token_a_decimals, 0),
    tokenBMint: textColumn(row.token_b_mint, ""),
    tokenBSymbol: textColumn(row.token_b_symbol, ""),
    tokenBDecimals: numberColumn(row.token_b_decimals, 0),
    entryPriceNative: numberColumn(row.entry_price_native, 0),
    entryQuotePriceUsd: nullableNumberColumn(row.entry_quote_price_usd),
    lowerPrice: numberColumn(row.lower_price, 0),
    upperPrice: numberColumn(row.upper_price, 0),
    depositedUsd: numberColumn(row.deposited_usd, 0),
    currentValueUsd: numberColumn(row.current_value_usd, 0),
    cumulativeFeesUsd: numberColumn(row.cumulative_fees_usd, 0),
    entryFeeAprPct: nullableNumberColumn(row.entry_fee_apr_pct),
    entryTvlUsd: numberColumn(row.entry_tvl_usd, 0),
    entryFeeRate: nullableNumberColumn(row.entry_fee_rate),
    entryPoolAgeHours: nullableNumberColumn(row.entry_pool_age_hours),
    openedAt: numberColumn(row.opened_at, 0),
    lastAccruedAt: numberColumn(row.last_accrued_at, 0),
    closedAt: nullableNumberColumn(row.closed_at),
    closeReason: nullableTextColumn(row.close_reason),
    realizedPnlUsd: nullableNumberColumn(row.realized_pnl_usd),
  };
}

function rowToOrcaPaperPosition(row: DbRow): OrcaPaperPositionRecord {
  return {
    positionId: textColumn(row.position_id, ""),
    poolAddress: textColumn(row.pool_address, ""),
    venue: "orca-whirlpool",
    pairName: textColumn(row.pair_name, ""),
    tokenXMint: textColumn(row.token_x_mint, ""),
    tokenXSymbol: nullableTextColumn(row.token_x_symbol),
    tokenXDecimals: nullableNumberColumn(row.token_x_decimals),
    tokenYMint: textColumn(row.token_y_mint, ""),
    tokenYSymbol: nullableTextColumn(row.token_y_symbol),
    tokenYDecimals: nullableNumberColumn(row.token_y_decimals),
    entryPriceNative: numberColumn(row.entry_price_native, 0),
    entryQuotePriceUsd: nullableNumberColumn(row.entry_quote_price_usd),
    entryTick: nullableNumberColumn(row.entry_tick),
    lowerTick: nullableNumberColumn(row.lower_tick),
    upperTick: nullableNumberColumn(row.upper_tick),
    tickSpacing: nullableNumberColumn(row.tick_spacing),
    lowerPrice: numberColumn(row.lower_price, 0),
    upperPrice: numberColumn(row.upper_price, 0),
    depositedUsd: numberColumn(row.deposited_usd, 0),
    currentValueUsd: numberColumn(row.current_value_usd, 0),
    cumulativeFeesUsd: numberColumn(row.cumulative_fees_usd, 0),
    entryFeeAprPct: nullableNumberColumn(row.entry_fee_apr_pct),
    entryTvlUsd: numberColumn(row.entry_tvl_usd, 0),
    entryFeeRatePpm: nullableNumberColumn(row.entry_fee_rate_ppm),
    entryPoolAgeHours: nullableNumberColumn(row.entry_pool_age_hours),
    openedAt: numberColumn(row.opened_at, 0),
    lastAccruedAt: numberColumn(row.last_accrued_at, 0),
    closedAt: nullableNumberColumn(row.closed_at),
    closeReason: nullableTextColumn(row.close_reason),
    realizedPnlUsd: nullableNumberColumn(row.realized_pnl_usd),
  };
}

/**
 * Read the paper-only Orca book directly from an existing SQLite file
 * WITHOUT migrations, WAL switching, chmod, or any write. A missing table
 * (pre-v44 database) returns [].
 */
export function readOrcaPaperBookReadOnly(dbPath: string): ReadonlyArray<OrcaPaperPositionRecord> {
  const db = new Database(dbPath, { readonly: true });
  try {
    const table = queryOne<{ name: string }>(
      db,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'orca_paper_positions'",
    );
    if (table === null) return [];
    const rows = queryAll<DbRow>(
      db,
      "SELECT * FROM orca_paper_positions ORDER BY opened_at DESC, position_id ASC",
    );
    return rows.map(rowToOrcaPaperPosition);
  } finally {
    db.close();
  }
}

/**
 * Read the paper-only Raydium book directly from an existing SQLite file
 * WITHOUT migrations, WAL switching, chmod, or any write. A missing table
 * (pre-v43 database) returns [].
 */
export function readRaydiumPaperBookReadOnly(
  dbPath: string,
): ReadonlyArray<RaydiumPaperPositionRecord> {
  const db = new Database(dbPath, { readonly: true });
  try {
    const table = queryOne<{ name: string }>(
      db,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'raydium_paper_positions'",
    );
    if (table === null) return [];
    const rows = queryAll<DbRow>(
      db,
      "SELECT * FROM raydium_paper_positions ORDER BY opened_at DESC, position_id ASC",
    );
    return rows.map(rowToRaydiumPaperPosition);
  } finally {
    db.close();
  }
}

function rowToSnapshot(row: DbRow, light = false): PoolSnapshot {
  return {
    poolAddress: String(row.pool_address),
    timestamp: Number(row.timestamp),
    activeBinId: Number(row.active_bin_id),
    tvlUsd: Number(row.tvl_usd),
    volume24hUsd: Number(row.volume_24h_usd),
    fees24hUsd: Number(row.fees_24h_usd),
    apr: Number(row.apr),
    currentPrice: Number(row.current_price),
    binStep: Number(row.bin_step),
    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
    tokenXSymbol: String((row.token_x_symbol ?? "") as unknown),
    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
    tokenYSymbol: String((row.token_y_symbol ?? "") as unknown),
    binArray: light
      ? {
          lowerBinId: Number(row.active_bin_id),
          upperBinId: Number(row.active_bin_id),
          bins: [],
          activeBinId: Number(row.active_bin_id),
          binStep: Number(row.bin_step),
          reservesKnown: nullableBooleanColumn(row.reserves_known) ?? undefined,
        }
      : deserializeBinArray(String(row.bin_array_json)),
    statsSource: parseStatsSource(String(row.stats_source)),
    // v30 capture enrichments: absent columns (pre-v30 rows read during
    // migration) and NULLs both surface as null = unknown.
    tokenXMint: row.token_x_mint == null ? undefined : String(row.token_x_mint),
    tokenYMint: row.token_y_mint == null ? undefined : String(row.token_y_mint),
    hasFarm: nullableBooleanColumn(row.has_farm),
    farmAprPct: nullableNumberColumn(row.farm_apr_pct),
    feeTvlRatio30m: nullableNumberColumn(row.fee_tvl_ratio_30m),
    feeTvlRatio1h: nullableNumberColumn(row.fee_tvl_ratio_1h),
    feeTvlRatio2h: nullableNumberColumn(row.fee_tvl_ratio_2h),
    feeTvlRatio4h: nullableNumberColumn(row.fee_tvl_ratio_4h),
    feeTvlRatio12h: nullableNumberColumn(row.fee_tvl_ratio_12h),
    feeTvlRatio24h: nullableNumberColumn(row.fee_tvl_ratio_24h),
    baseFeePct: nullableNumberColumn(row.base_fee_pct),
    binUtilization: nullableNumberColumn(row.bin_utilization),
    reservesKnown: nullableBooleanColumn(row.reserves_known),
    venue: parseVenueId(row.venue),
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
