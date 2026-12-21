/**
 * Chain reconciliation and position discovery: reconcile the tracked book
 * against on-chain positions, resolve pending closes, adopt or close external
 * positions and keep the persisted range/symbol state in sync.
 */

import { addBoundedSet } from "../bounded-collections.js";
import { PositionRecord } from "../db-service.js";
import { persist, positionsForPool, resolveTargetPosition } from "../execution-helpers.js";
import {
  forgetUnpersistedPendingEnter,
  parsePendingEnterContext,
  PENDING_ENTER_METADATA_PREFIX,
  pendingEnterMetadataKey,
  recallUnpersistedPendingEnter,
  rememberUnpersistedPendingEnter,
  type PendingEnterContext,
} from "../pending-enter-context.js";
import { type AdapterApi, type DbApi, type MemoryApi } from "../services.js";
import { type TaEntryDip } from "../ta-signals.js";
import { isMintPrefixSymbol } from "../token-metadata-cache.js";
import {
  AgentDecision,
  BinArray,
  EntryStrategySpec,
  PoolMetrics,
  poolQuotePriceUsd,
  PoolState,
  Position,
} from "../types.js";
import { logger, MAX_WARNED_POOLS } from "./cycle-support.js";
import { type DynamicFeeRegimeVerdict } from "./dynamic-fee-regime.js";
import { LiveExecPool } from "./execution-context.js";
import { type SiblingGuardVerdict } from "./sibling-guard.js";
import { randomUUID } from "crypto";
import { Effect } from "effect";

export type PositionReconcileResult = {
  succeeded: boolean;
  unresolvedPoolAddresses: ReadonlySet<string>;
};

export function toRiskPosition(pos: PositionRecord): Position {
  return {
    id: pos.positionId,
    poolAddress: pos.poolAddress,
    poolName: `${pos.tokenXSymbol}/${pos.tokenYSymbol}`,
    lowerBinId: pos.lowerBinId,
    upperBinId: pos.upperBinId,
    liquidityShares: 0n,
    depositedUsd: pos.depositedUsd,
    currentValueUsd: pos.currentValueUsd,
    unrealizedPnlUsd: pos.currentValueUsd - pos.depositedUsd,
    feesEarnedUsd: 0,
    openedAt: pos.timestamp,
  };
}

/** Bins-fetch skip: a safety-rejected pool with no held positions needs no bins,
 * snapshot, or metrics (saves 1-2 Solana RPC per rejected pool). Held-position
 * pools still fetch bins so protective exits keep running. */
export function isSafetyBinsSkippable(
  trackedPositions: Map<string, PositionRecord>,
  poolAddress: string,
  safetyRejected: boolean,
): boolean {
  return safetyRejected && positionsForPool(trackedPositions, poolAddress).length === 0;
}

/** Mean age of tracked positions in minutes (0 when none open). */
export function avgTrackedPositionAgeMin(
  trackedPositions: Map<string, PositionRecord>,
  now: number,
): number {
  if (trackedPositions.size === 0) return 0;
  let totalMs = 0;
  for (const pos of trackedPositions.values()) totalMs += now - pos.timestamp;
  return totalMs / trackedPositions.size / 60_000;
}

/**
 * Idle-redeploy confidence (P2 3654054423 + follow-up 3655288403): repo
 * doctrine (AGENTS.md §decision-loop) gives a modeled/fabricated fee/IL ratio
 * NO vote in an ENTER gate in EITHER direction. gecko candidates reach the pass
 * with feeIlRatioKnown=false (their fee figure is a binStep base-rate MODEL on
 * real volume), so the fee term is applied ONLY when the ratio is measured
 * (datapi) — exactly how weightedEntryScore drops its fee term when
 * feeIlRatioKnown is false. A modeled ratio can neither RAISE nor LOWER
 * redeploy confidence.
 *
 * An absent fee signal must neither HELP nor BLOCK a qualified candidate. A
 * flat fail-closed 0.5 sat below the default CONFIDENCE_THRESHOLD=0.65 and
 * rejected EVERY gecko candidate (gecko qualifies on measured volume/TVL +
 * on-chain bin utilization, never on fees). So when fee/IL is unknown the
 * confidence is derived from the signals that ARE known — measured volume
 * authenticity and on-chain bin utilization — while the modeled fee stays
 * silent. Known signals vote; the modeled fee does not.
 */
export function computeIdleRedeployConfidence(args: {
  readonly feeIlRatio: number;
  readonly feeIlRatioKnown: boolean;
  readonly volumeAuthenticity: number;
  readonly volumeAuthenticityKnown: boolean;
  readonly binUtilization: number;
  readonly binUtilizationKnown: boolean;
}): number {
  if (args.feeIlRatioKnown) {
    return Math.min(0.5 + args.feeIlRatio * 0.05, 0.85);
  }
  let confidence = 0.5;
  if (args.volumeAuthenticityKnown) {
    confidence += 0.1 + Math.max(0, args.volumeAuthenticity - 0.8) * 0.25;
  }
  if (args.binUtilizationKnown) {
    confidence += 0.05 + args.binUtilization * 0.1;
  }
  return Math.min(Math.max(confidence, 0), 0.85);
}

/**
 * A pool that passed this cycle's ENTER candidate conditions + weighted entry
 * score in-pool but whose normal ENTER did not consume the slot — eligible
 * for the opt-in idle-capital redeploy pass after the pools loop. The pass
 * re-runs evaluatePerPoolAllocation and the full risk tail verbatim before
 * executing, so the candidate record carries no authority to bypass anything;
 * it only seeds the pass's score-ranked choice.
 */
export interface IdleRedeployCandidate {
  readonly poolAddress: string;
  readonly pool: PoolState;
  readonly metrics: PoolMetrics;
  readonly entryScore: number;
  readonly feeIlRatio: number;
  /**
   * The size the normal conservative path chose (or proposed) for this pool.
   * Mutable on purpose: when the normal ENTER for the pool actually executes,
   * the in-slot tail overwrites this with the FINAL executed size
   * (post-overlay, post-risk-adjustment) so the widened-size guard compares
   * against the position really opened, not a stale pre-overlay figure
   * (follow-up 3655404934). Candidates whose pool did not enter keep the
   * pre-computed size.
   */
  normalEntrySizeUsd: number;
  readonly volatilityStddev: number;
  readonly netDriftBins: number;
  /**
   * Runner-lane classification captured ONCE here (same `isMarketRunner`
   * predicate the in-slot tail uses). Redeploy dispatch must apply the runner
   * ask/dip policy from this, never from `decision.positionMode` — a redeploy
   * decision is a standard ENTER with no positionMode, so deriving the lane
   * from the decision silently funded runners on the wrong side of the book.
   */
  readonly runner: boolean;
  /** Bear-lane TA carry (captured at vetting time; redeploy re-derives shape/dip from these). */
  readonly taAthProximity?: number | null | undefined;
  readonly taAtSupport?: boolean | undefined;
  readonly taDip?: TaEntryDip | null | undefined;
  /**
   * Per-pool-CYCLE quality-gate inputs. The redeploy pass runs after the pools
   * loop (outside this pool's cycle scope), so the verdicts it must honor — and
   * the bin array its crowding screen reads — travel on the record. They
   * describe the same cycle the candidate qualified in; a stale candidate drops
   * out at the next refresh.
   */
  readonly siblingGuard: SiblingGuardVerdict;
  readonly dynamicFeeRegime: DynamicFeeRegimeVerdict;
  readonly binArray: BinArray | null;
}

export function pendingMutationPosition(
  trackedPositions: Map<string, PositionRecord>,
  decision: AgentDecision,
): PositionRecord | undefined {
  if (decision.action !== "EXIT" && decision.action !== "REBALANCE") return undefined;
  const target = resolveTargetPosition(trackedPositions, decision);
  return target?.closePendingVerificationAt != null ? target : undefined;
}

/** On-chain position identity from either reconcile source (chain or Data API). */
interface ReconcilablePosition {
  readonly poolAddress: string;
  readonly positionPubKey: string;
  readonly lowerBinId: number | null;
  readonly upperBinId: number | null;
}

type RangedReconcilablePosition = ReconcilablePosition & {
  readonly lowerBinId: number;
  readonly upperBinId: number;
};

/** Reconcile wallet address (null = walletless; reconcile degrades to success). */
function resolveReconcileWallet(adapter: AdapterApi): string | null | undefined {
  if (!adapter.hasWallet()) return null;
  return adapter.getWalletAddress();
}

/**
 * Chain-only external-close resolution. A Data API feed must never drive a
 * close: a stale/partial crawl would falsely mark a live position as absent.
 * The ledger row is retained with unknown realized PnL for forensics.
 */
function pruneExternallyClosedPositions(
  db: DbApi,
  memory: MemoryApi,
  trackedPositions: Map<string, PositionRecord>,
  onChainByPubkey: ReadonlyMap<string, ReconcilablePosition>,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    for (const [positionId, pos] of trackedPositions) {
      if (pos.positionPubKey && !onChainByPubkey.has(pos.positionPubKey)) {
        console.warn(
          `Reconciling: position ${positionId} on ${pos.poolAddress} no longer on-chain — closing ledger without realized PnL`,
        );
        const closed = yield* closeExternallyAbsent(db, pos, "cycle");
        if (!closed) continue;
        trackedPositions.delete(positionId);
        yield* memory
          .upsert({
            category: "warning",
            content: `Position ${positionId} on ${pos.poolAddress} was closed externally (e.g. via Solscan/Meteora UI). Removed from tracking.`,
            poolAddress: pos.poolAddress,
          })
          .pipe(Effect.catch(() => Effect.void));
      }
    }
  });
}

function saveCloseResolutionEvent(
  db: DbApi,
  pos: PositionRecord,
  resolution: "chain_absent" | "chain_present",
  source: "cycle" | "pending",
): Effect.Effect<boolean, never> {
  return db
    .savePositionEvent({
      id: randomUUID(),
      poolAddress: pos.poolAddress,
      positionPubKey: pos.positionPubKey,
      positionId: pos.positionId,
      event: "EXIT_ATTEMPT",
      valueUsd: null,
      feesUsd: null,
      price: null,
      metadata: {
        phase: resolution === "chain_absent" ? "resolution_attempt" : "resolution",
        resolution,
        source,
        ...(resolution === "chain_absent"
          ? { realizedPnlUsd: null, pricing: "unresolved" }
          : undefined),
      },
      createdAt: Date.now(),
    })
    .pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
    );
}

/** Preserve the ledger when an authoritative chain read proves the account absent. */
export function closeExternallyAbsent(
  db: DbApi,
  pos: PositionRecord,
  source: "cycle" | "pending",
): Effect.Effect<boolean, never> {
  return Effect.gen(function* () {
    // A manual `prism close` (or a concurrent autonomous exit) may have already
    // closed the row between the cycle snapshot and this reconcile. Never
    // overwrite a booked realized PnL with the unknown-PnL external-close path.
    const current = yield* db
      .getPosition(pos.positionId)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (current?.closedAt != null) return true;
    const recorded = yield* saveCloseResolutionEvent(db, pos, "chain_absent", source);
    if (!recorded) return false;
    // Absence evidence is written BEFORE the close: the close clears the
    // pending marker, so a crash between the two writes would otherwise leave
    // restart with neither pending work to probe nor durable proof to reject
    // the lagging Data API row — and a later pass could re-adopt the closed
    // account with a zero basis. Writing the tombstone first means a crash
    // leaves an open row plus evidence; a fresh chain presence clears it.
    if (pos.positionPubKey !== null) {
      const tombstoned = yield* db
        .setMetadata(chainAbsentPubkeyKey(pos.positionPubKey), String(Date.now()))
        .pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        );
      // No durable absence proof = no close: keep the pending row so the next
      // pass probes again instead of clearing the marker without evidence.
      if (!tombstoned) return false;
    }
    return yield* db.closePosition(pos.positionId, null).pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
    );
  });
}

/** Durable proof that a direct chain probe found this position account absent. */
const CHAIN_ABSENT_PUBKEY_PREFIX = "chain_absent_pubkey:";

function chainAbsentPubkeyKey(pubkey: string): string {
  return `${CHAIN_ABSENT_PUBKEY_PREFIX}${pubkey}`;
}

function hasChainAbsentTombstone(tombstone: string | null): tombstone is string {
  return tombstone !== null && tombstone !== "";
}

function resolvePendingCloses(
  db: DbApi,
  memory: MemoryApi,
  trackedPositions: Map<string, PositionRecord>,
  resolvePresence: (pos: PositionRecord) => Effect.Effect<boolean | null, never>,
  pendingIds: readonly string[],
): Effect.Effect<ReadonlySet<string>, never> {
  return Effect.gen(function* () {
    // Pubkeys a direct probe disproved this pass. The Data API feed can still
    // list them (it lags); the caller must not re-adopt the same stale row.
    const disproved = new Set<string>();
    for (const positionId of pendingIds) {
      const pos = yield* db.getPosition(positionId).pipe(Effect.catch(() => Effect.succeed(null)));
      if (pos === null || pos.positionPubKey === null) continue;
      const present = yield* resolvePresence(pos);
      if (present === null) {
        logger.warn("Pending close remains unresolved — awaiting authoritative chain evidence", {
          pool: pos.poolAddress,
          position: positionId,
        });
        continue;
      }
      if (present) {
        const restored = { ...pos, closePendingVerificationAt: null };
        const saved = yield* db.savePosition(restored).pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        );
        if (!saved) continue;
        const cleared = yield* db.clearClosePendingVerification(positionId).pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        );
        if (!cleared) continue;
        trackedPositions.set(positionId, restored);
        yield* saveCloseResolutionEvent(db, pos, "chain_present", "pending");
        continue;
      }
      const closed = yield* closeExternallyAbsent(db, pos, "pending");
      if (!closed) continue;
      disproved.add(pos.positionPubKey);
      trackedPositions.delete(positionId);
      yield* memory
        .upsert({
          category: "warning",
          content: `Pending close for ${positionId} resolved from an authoritative chain read: position is absent.`,
          poolAddress: pos.poolAddress,
        })
        .pipe(Effect.catch(() => Effect.void));
    }
    return disproved;
  });
}

/** Direct single-account presence probe (survives wallet-wide getProgramAccounts outages). */
function directPendingPresenceResolver(
  adapter: AdapterApi,
): (pos: PositionRecord) => Effect.Effect<boolean | null, never> {
  return (pos) => {
    const pubkey = pos.positionPubKey;
    const probe = adapter.getPositionAccountExists;
    if (pubkey === null || probe === undefined) return Effect.succeed(null);
    return probe(pubkey).pipe(
      Effect.map((exists): boolean | null => exists),
      Effect.catch((err) =>
        Effect.sync(() => {
          logger.warn("Pending-close direct account probe failed — keeping pending", {
            pool: pos.poolAddress,
            position: pos.positionId,
            error: err instanceof Error ? err.message : String(err),
          });
          return null;
        }),
      ),
    );
  };
}

function resolvePendingClosesDuringReconcile(
  adapter: AdapterApi,
  db: DbApi,
  memory: MemoryApi,
  trackedPositions: Map<string, PositionRecord>,
  source: "chain" | "datapi" | "unknown",
  onChainByPubkey?: ReadonlyMap<string, ReconcilablePosition>,
): Effect.Effect<ReadonlySet<string>, never> {
  return Effect.gen(function* () {
    const pendingIds = yield* db
      .getPendingCloseVerificationPositions()
      .pipe(Effect.catch(() => Effect.succeed([])));
    if (pendingIds.length === 0) return new Set<string>();
    const presence =
      source === "chain" && onChainByPubkey !== undefined
        ? (pos: PositionRecord): Effect.Effect<boolean | null, never> =>
            Effect.succeed(pos.positionPubKey !== null && onChainByPubkey.has(pos.positionPubKey))
        : directPendingPresenceResolver(adapter);
    return yield* resolvePendingCloses(db, memory, trackedPositions, presence, pendingIds);
  });
}

/**
 * Range-sync for one tracked position — chain-only (source authority). A
 * tracked position whose on-chain range moved under the same pubkey is
 * synced back to the real range instead of deciding on stale bins. On the
 * Data API path the range is never mutated from a third-party view.
 */
function syncDriftedPositionRange(
  db: DbApi,
  memory: MemoryApi,
  trackedPositions: Map<string, PositionRecord>,
  tracked: PositionRecord,
  onChainPos: ReconcilablePosition,
  source: "chain" | "datapi",
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    if (source !== "chain") return;
    if (onChainPos.lowerBinId === null || onChainPos.upperBinId === null) return;
    if (
      tracked.lowerBinId === onChainPos.lowerBinId &&
      tracked.upperBinId === onChainPos.upperBinId
    ) {
      return;
    }
    console.warn(
      `Reconciling: position ${onChainPos.positionPubKey} on ${onChainPos.poolAddress} range drifted on-chain (${tracked.lowerBinId}-${tracked.upperBinId} → ${onChainPos.lowerBinId}-${onChainPos.upperBinId}) — syncing record`,
    );
    const updated: PositionRecord = {
      ...tracked,
      lowerBinId: onChainPos.lowerBinId,
      upperBinId: onChainPos.upperBinId,
    };
    trackedPositions.set(onChainPos.positionPubKey, updated);
    yield* persist(`savePosition ${updated.positionId}`, db.savePosition(updated));
    yield* memory
      .upsert({
        category: "warning",
        content: `Position ${onChainPos.positionPubKey} on ${onChainPos.poolAddress} range synced to on-chain state (${onChainPos.lowerBinId}-${onChainPos.upperBinId}).`,
        poolAddress: onChainPos.poolAddress,
      })
      .pipe(Effect.catch(() => Effect.void));
  });
}

/** Stored symbol rewritten only when it is a mint-prefix fallback and the
 *  resolved symbol is a real one (mirrors the CLI enrichment rule). */
function resolvedSymbolOrStored(stored: string, resolved: string, mint: string): string {
  if (!isMintPrefixSymbol(stored, mint)) return stored;
  return isMintPrefixSymbol(resolved, mint) ? stored : resolved;
}

/** A mint-prefix fallback is exactly 4 chars (`mint.slice(0, 4)`). */
function hasPotentialPrefixSymbol(pos: PositionRecord): boolean {
  return pos.tokenXSymbol.length === 4 || pos.tokenYSymbol.length === 4;
}

/**
 * Symbol rewrite for one tracked position: a symbol snapshotted at adoption
 * time as a mint prefix (`6GmA…`) is never rewritten by range sync, so the
 * row stays prefix-invisible forever. When either stored symbol could be a
 * prefix, fetch the pool once (deduped per reconcile via `poolCache`), verify
 * against the pool's mints, and persist the resolved symbols onto the current
 * tracked record (preserving any range sync applied just before).
 */
function syncPrefixSymbols(
  adapter: AdapterApi,
  db: DbApi,
  trackedPositions: Map<string, PositionRecord>,
  tracked: PositionRecord,
  poolCache: Map<string, PoolState | null>,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    if (!hasPotentialPrefixSymbol(tracked)) return;
    let pool = poolCache.get(tracked.poolAddress);
    if (pool === undefined) {
      pool = yield* adapter
        .getPoolState(tracked.poolAddress)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      poolCache.set(tracked.poolAddress, pool);
    }
    if (pool === null) return;
    const key = trackedPositions.has(tracked.positionId)
      ? tracked.positionId
      : (tracked.positionPubKey ?? tracked.positionId);
    const current = trackedPositions.get(key) ?? tracked;
    const tokenXSymbol = resolvedSymbolOrStored(
      current.tokenXSymbol,
      pool.tokenXSymbol,
      pool.tokenX,
    );
    const tokenYSymbol = resolvedSymbolOrStored(
      current.tokenYSymbol,
      pool.tokenYSymbol,
      pool.tokenY,
    );
    if (tokenXSymbol === current.tokenXSymbol && tokenYSymbol === current.tokenYSymbol) return;
    console.warn(
      `Reconciling: position ${current.positionId} on ${current.poolAddress} token symbols rewritten from mint-prefix (${current.tokenXSymbol}/${current.tokenYSymbol} → ${tokenXSymbol}/${tokenYSymbol})`,
    );
    const updated: PositionRecord = { ...current, tokenXSymbol, tokenYSymbol };
    trackedPositions.set(key, updated);
    yield* persist(`savePosition ${updated.positionId}`, db.savePosition(updated));
  });
}

/** Pubkeys already warned about as unadopted external positions this process,
 *  so the adoption-disabled skip does not warn + memory-spam every cycle. */
const unadoptedExternalWarnedPubkeys = new Set<string>();

/** External-position adoption decision: any-pool adoption
 *  (`RECONCILE_ADOPT_EXTERNAL_POSITIONS`, default on) or a scan-set pool —
 *  but NEVER in paper mode, where a wallet key must not leak live chain
 *  positions into the paper book even on scan-set pools. */
function shouldAdoptExternalPosition(
  adoptExternalPositions: boolean,
  poolInScanSet: boolean,
  paperMode = false,
): boolean {
  return !paperMode && (adoptExternalPositions || poolInScanSet);
}

/** One-time-per-pubkey warning (+ memory entry) for an external position
 *  skipped because adoption is disabled and its pool is outside the scan set. */
function reportUnadoptedExternalPosition(
  memory: MemoryApi,
  onChainPos: ReconcilablePosition,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    if (unadoptedExternalWarnedPubkeys.has(onChainPos.positionPubKey)) return;
    addBoundedSet(unadoptedExternalWarnedPubkeys, onChainPos.positionPubKey, MAX_WARNED_POOLS);
    console.warn(
      `Reconciling: skipping external position ${onChainPos.positionPubKey} on ${onChainPos.poolAddress} (pool not in scan set and RECONCILE_ADOPT_EXTERNAL_POSITIONS=false) — not adding to tracking`,
    );
    yield* memory
      .upsert({
        category: "warning",
        content: `External position ${onChainPos.positionPubKey} on ${onChainPos.poolAddress} skipped during reconcile: pool not in scan set and RECONCILE_ADOPT_EXTERNAL_POSITIONS=false.`,
        poolAddress: onChainPos.poolAddress,
      })
      .pipe(Effect.catch(() => Effect.void));
  });
}

/**
 * Build the durable context from the decision + entry range at submission time.
 * The configured exit policy (TP ladder + invalidation stop) rides along so a
 * position that lands AFTER an ambiguous send keeps the ladder the direct
 * confirmation path would have saved.
 */
function buildPendingEnterContext(input: {
  readonly decision: AgentDecision;
  readonly pool: LiveExecPool;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly positionPubKey: string;
  readonly signature: string | null;
  readonly entryDipOffsetBins: number | undefined;
  readonly launchRunner: boolean;
  readonly entrySolPriceUsd: number | null;
  readonly entryStrategySpec: EntryStrategySpec;
  readonly signalTimestamp: number | undefined;
  readonly signalSnapshotId: number | undefined;
}): PendingEnterContext {
  return {
    poolAddress: input.decision.poolAddress,
    positionPubKey: input.positionPubKey,
    signature: input.signature,
    depositedUsd: Math.max(0, input.decision.positionSizeUsd ?? 0),
    positionMode: input.decision.positionMode ?? null,
    launchRunner: input.launchRunner,
    entryPriceUsd: Number.isFinite(input.pool.currentPrice) ? input.pool.currentPrice : null,
    entryDipOffsetBins: input.entryDipOffsetBins ?? null,
    entrySolPriceUsd: input.entrySolPriceUsd,
    entrySignalTimestamp: input.signalTimestamp ?? null,
    entrySignalSnapshotId: input.signalSnapshotId ?? null,
    activeBinId: input.pool.activeBinId,
    quotePriceUsd: poolQuotePriceUsd(input.pool),
    entryStrategySpec: input.entryStrategySpec,
    tpLadderJson: input.decision.tpLadderJson ?? null,
    invalidationStopPrice: input.decision.invalidationStopPrice ?? null,
    createdAtMs: Date.now(),
  };
}

/**
 * Pending-ENTER context for an unresolved attempt, or null when the identity is
 * unknown (reconcile can only match by position pubkey).
 */
export function pendingEnterContextForUnresolved(input: {
  readonly unresolved: {
    readonly signature: string | null;
    readonly positionPubKey: string | null;
  } | null;
  readonly decision: AgentDecision;
  readonly pool: LiveExecPool;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly entryDipOffsetBins: number | undefined;
  readonly launchRunner: boolean;
  readonly entrySolPriceUsd: number | null;
  readonly entryStrategySpec: EntryStrategySpec;
  readonly signalTimestamp: number | undefined;
  readonly signalSnapshotId: number | undefined;
}): PendingEnterContext | null {
  const positionPubKey = input.unresolved?.positionPubKey;
  if (positionPubKey === null || positionPubKey === undefined) return null;
  return buildPendingEnterContext({
    decision: input.decision,
    pool: input.pool,
    lowerBinId: input.lowerBinId,
    upperBinId: input.upperBinId,
    positionPubKey,
    signature: input.unresolved?.signature ?? null,
    entryDipOffsetBins: input.entryDipOffsetBins,
    launchRunner: input.launchRunner,
    entrySolPriceUsd: input.entrySolPriceUsd,
    entryStrategySpec: input.entryStrategySpec,
    signalTimestamp: input.signalTimestamp,
    signalSnapshotId: input.signalSnapshotId,
  });
}

/**
 * Position record for a discovered ENTER the engine itself submitted. The
 * on-chain range is authoritative; everything else comes from the submission
 * context so the ledger keeps its real cost basis and lane.
 */
function positionRecordFromPendingEnter(
  pending: PendingEnterContext,
  pool: PoolState,
  onChainPos: RangedReconcilablePosition,
): PositionRecord {
  const runnerEntry = pending.launchRunner === true;
  return {
    positionId: pending.positionPubKey,
    poolAddress: pending.poolAddress,
    positionPubKey: pending.positionPubKey,
    depositedUsd: pending.depositedUsd,
    currentValueUsd: pending.depositedUsd,
    tokenXSymbol: pool.tokenXSymbol,
    tokenYSymbol: pool.tokenYSymbol,
    tokenXMint: pool.tokenX,
    tokenYMint: pool.tokenY,
    activeBinId: pool.activeBinId,
    lowerBinId: onChainPos.lowerBinId,
    upperBinId: onChainPos.upperBinId,
    timestamp: pending.createdAtMs,
    outOfRangeSince: null,
    oorCycleCount: 0,
    lastFeeClaimAt: pending.createdAtMs,
    trailingStopThreshold: null,
    highestValueUsd: null,
    lastRebalanceAt: 0,
    paperExitedAt: null,
    entrySignalTimestamp: pending.entrySignalTimestamp,
    entrySignalSnapshotId: pending.entrySignalSnapshotId,
    entryPriceUsd: pending.entryPriceUsd,
    // Deposit legs were never observed (the adapter response was lost): keep
    // them unknown rather than fabricating a 50/50 split.
    entryAmountXUsd: null,
    entryAmountYUsd: null,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    cumulativeFeesClaimedSol: 0,
    cumulativeRewardsClaimedSol: 0,
    closedAt: null,
    realizedPnlUsd: null,
    entrySolPriceUsd: pending.entrySolPriceUsd,
    realizedPnlSol: null,
    positionMode: pending.positionMode,
    // Restore the configured exit policy: a position that landed after an
    // ambiguous send must keep the ladder + invalidation stop the direct
    // confirmation path saves, or the configured exits can never run.
    tpLadderJson: pending.tpLadderJson,
    invalidationStopPrice: pending.invalidationStopPrice,
    launchRunner: runnerEntry ? true : null,
    launchRunnerSteps: runnerEntry ? 0 : null,
    launchRunnerAnchorPrice: runnerEntry ? pending.entryPriceUsd : null,
    valuationAnchorPriceUsd: pending.entryPriceUsd,
    valuationAnchorBinId: pending.activeBinId,
    valuationAnchorValueUsd: pending.depositedUsd,
    valuationAnchorQuotePriceUsd: pending.quotePriceUsd,
    // Entry overhead was never measured (the adapter response was lost): NULL
    // keeps realized PnL honest rather than booking rent as profit.
    entryOverheadUsd: null,
    entryDistribution: pending.entryStrategySpec,
    redistributionAnchorBinId: pending.activeBinId,
  };
}

/**
 * Read + validate the pending-ENTER context for one discovered position.
 *
 * Three outcomes, never two: a stored context whose pool does not match the
 * on-chain position is warned about and treated as external, a SUCCESSFUL read
 * with no context is a genuine external position, and a FAILED read is neither —
 * classifying it as external would save a zero-basis row even though the real
 * basis is already in the database.
 */
type PendingEnterResolution =
  | { readonly kind: "own"; readonly context: PendingEnterContext }
  | { readonly kind: "external" }
  | { readonly kind: "lookup_failed" };

function readPendingEnterContext(
  db: DbApi,
  onChainPos: RangedReconcilablePosition,
): Effect.Effect<PendingEnterResolution, never> {
  const key = pendingEnterMetadataKey(onChainPos.positionPubKey);
  return Effect.gen(function* () {
    const read = yield* db.getMetadata(key).pipe(
      Effect.map((raw) => ({ ok: true as const, raw })),
      Effect.catch(() => Effect.succeed({ ok: false as const, raw: null })),
    );
    if (!read.ok) return { kind: "lookup_failed" } as const;
    const pending =
      parsePendingEnterContext(read.raw) ??
      recallUnpersistedPendingEnter(onChainPos.positionPubKey);
    if (pending === null) return { kind: "external" } as const;
    if (pending.poolAddress !== onChainPos.poolAddress) {
      console.warn(
        `Reconciling: pending ENTER context for ${onChainPos.positionPubKey} names pool ${pending.poolAddress}, found ${onChainPos.poolAddress} — treating as external`,
      );
      return { kind: "external" } as const;
    }
    // A context recalled from the unpersisted cache means the first durable
    // write failed: retry it now (best effort) so a restart cannot lose it.
    if (read.raw === null || read.raw.length === 0) {
      yield* rememberPendingEnterContextDurably(db, pending);
    }
    return { kind: "own", context: pending } as const;
  });
}

/** Write (or retry writing) the context, keeping it in memory when the write fails. */
export function rememberPendingEnterContextDurably(
  db: DbApi,
  context: PendingEnterContext,
): Effect.Effect<boolean, never> {
  return db
    .setMetadata(pendingEnterMetadataKey(context.positionPubKey), JSON.stringify(context))
    .pipe(
      Effect.map(() => {
        forgetUnpersistedPendingEnter(context.positionPubKey);
        return true;
      }),
      Effect.catch((err) =>
        Effect.sync(() => {
          console.warn(
            `Pending ENTER ${context.positionPubKey}: metadata write failed (${err instanceof Error ? err.message : String(err)}) — keeping the context in memory and retrying at reconcile`,
          );
          rememberUnpersistedPendingEnter(context);
          return false;
        }),
      ),
    );
}

/**
 * Pools that carry a stored pending-ENTER context. Adoption has not completed,
 * so reconcile must keep retrying them regardless of scan-set membership: a
 * launch-only pool drops out of the next reconcile input, and with external
 * adoption off the guard would skip it before the pending lookup is retried —
 * leaving a position that exists on-chain without its ledger row.
 */
function pendingEnterContextPools(db: DbApi): Effect.Effect<ReadonlyArray<string>, never> {
  return db.getMetadataByPrefix(PENDING_ENTER_METADATA_PREFIX).pipe(
    Effect.map((entries) => {
      const pools = new Set<string>();
      for (const value of entries.values()) {
        const context = parsePendingEnterContext(value);
        if (context !== null) pools.add(context.poolAddress);
      }
      return [...pools];
    }),
    // A failed read only means "no extra pools this pass": the scan set is
    // still reconciled, and the context itself stays stored for the next try.
    Effect.catch(() => Effect.succeed<ReadonlyArray<string>>([])),
  );
}

/**
 * Finish an adoption whose position row never reached SQLite.
 *
 * The pending ENTER context is written BEFORE the position row and cleared only
 * AFTER a successful upsert, so a stored context on an already-TRACKED position
 * is exactly the evidence that the adoption write failed. The tracked branch
 * would otherwise never retry it — an unchanged range and resolved symbols take
 * the no-write path, and a later unrelated save does not finish the adoption.
 * The in-memory position stays visible to exposure/exit checks throughout; only
 * the durable row and the one-shot context wait on storage.
 */
function completePendingEnterAdoption(
  db: DbApi,
  memory: MemoryApi,
  trackedPositions: Map<string, PositionRecord>,
  tracked: PositionRecord,
): Effect.Effect<void, never> {
  const positionPubKey = tracked.positionPubKey;
  if (positionPubKey === null) return Effect.void;
  const key = pendingEnterMetadataKey(positionPubKey);
  return Effect.gen(function* () {
    const read = yield* db.getMetadata(key).pipe(
      Effect.map((raw) => ({ ok: true as const, raw })),
      Effect.catch(() => Effect.succeed({ ok: false as const, raw: null })),
    );
    // A failed read cannot prove the adoption finished: leave the context for
    // the next pass instead of declaring it done.
    if (!read.ok) return;
    const pending =
      parsePendingEnterContext(read.raw) ?? recallUnpersistedPendingEnter(positionPubKey);
    if (pending === null) return;
    if (pending.poolAddress !== tracked.poolAddress) {
      console.warn(
        `Reconciling: pending ENTER context for tracked ${positionPubKey} names pool ${pending.poolAddress}, found ${tracked.poolAddress} — dropping the stale context`,
      );
      yield* db.setMetadata(key, "").pipe(Effect.catch(() => Effect.void));
      forgetUnpersistedPendingEnter(positionPubKey);
      return;
    }
    const current = trackedPositions.get(tracked.positionId) ?? tracked;
    const saved = yield* db.savePosition(current).pipe(
      Effect.map(() => true),
      Effect.catch((err) =>
        Effect.sync(() => {
          console.warn(
            `Reconciling: adoption retry for ${positionPubKey} failed (${err instanceof Error ? err.message : String(err)}) — keeping the pending context and retrying next pass`,
          );
          return false;
        }),
      ),
    );
    if (!saved) return;
    // Persisted: now the one-shot context can be cleared and the confirmation
    // recorded (the adoption path's own cleanup never ran).
    yield* db.setMetadata(key, "").pipe(Effect.catch(() => Effect.void));
    forgetUnpersistedPendingEnter(positionPubKey);
    yield* memory
      .upsert({
        category: "warning",
        content: `Pending ENTER ${positionPubKey} in ${tracked.poolAddress} confirmed on-chain and adopted with its entry context (deposited $${pending.depositedUsd.toFixed(2)}).`,
        poolAddress: tracked.poolAddress,
      })
      .pipe(Effect.catch(() => Effect.void));
  });
}

/** Zero-basis row for a position the engine did not submit. */
function externalPositionRecord(
  pool: PoolState,
  onChainPos: RangedReconcilablePosition,
): PositionRecord {
  return {
    positionId: onChainPos.positionPubKey,
    poolAddress: onChainPos.poolAddress,
    positionPubKey: onChainPos.positionPubKey,
    depositedUsd: 0,
    currentValueUsd: 0,
    tokenXSymbol: pool.tokenXSymbol,
    tokenYSymbol: pool.tokenYSymbol,
    tokenXMint: pool.tokenX,
    tokenYMint: pool.tokenY,
    activeBinId: pool.activeBinId,
    lowerBinId: onChainPos.lowerBinId,
    upperBinId: onChainPos.upperBinId,
    timestamp: Date.now(),
    outOfRangeSince: null,
    oorCycleCount: 0,
    lastFeeClaimAt: Date.now(),
    trailingStopThreshold: null,
    highestValueUsd: null,
    lastRebalanceAt: 0,
    paperExitedAt: null,
    entrySignalTimestamp: null,
    entrySignalSnapshotId: null,
    entryPriceUsd: null,
    entryAmountXUsd: null,
    entryAmountYUsd: null,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    closedAt: null,
    realizedPnlUsd: null,
    // Discovered external position: no ENTER was ours, so the entry SOL
    // price is unknown (NULL) and realizedPnlSol will stay null at close.
    // Historical claims are unknown too — leave the per-flow SOL cumulatives
    // NULL rather than claiming an exact zero.
    entrySolPriceUsd: null,
    realizedPnlSol: null,
    cumulativeFeesClaimedSol: null,
    cumulativeRewardsClaimedSol: null,
  };
}

/**
 * Adopt one newly discovered on-chain position (on a scan-set pool, or on any
 * pool when external adoption is on; tombstoned reaped-empty ghosts stay
 * excluded until the bound lapses).
 */
function discoverExternalPosition(
  adapter: AdapterApi,
  db: DbApi,
  memory: MemoryApi,
  trackedPositions: Map<string, PositionRecord>,
  unresolvedPoolAddresses: Set<string>,
  onChainPos: RangedReconcilablePosition,
  adoptedOutsideScanSet: boolean,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    // Never re-admit an account the engine already reaped as empty-on-chain
    // (rent reclaim may have failed, leaving the ghost account in the
    // wallet's on-chain set). Without this guard, reconcile would re-discover
    // the phantom row every cycle -> pointless EXIT -> reap churn. Bounded so
    // a later legitimate refill of the same account is eventually re-admitted.
    const reapTombstone = yield* db
      .getMetadata(`reaped_empty:${onChainPos.positionPubKey}`)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (reapTombstone !== null && Date.now() < Number(reapTombstone)) {
      console.warn(
        `Reconciling: skipping re-admission of reaped-empty position ${onChainPos.positionPubKey} on ${onChainPos.poolAddress} (ghost on-chain account)`,
      );
      return;
    }
    // The engine's OWN submitted-but-unresolved ENTER: match it before the
    // external-adoption path so the ledger keeps the real cost basis, lane and
    // signal context. Without this, a landed ENTER whose confirmation timed out
    // was adopted with `depositedUsd: 0` and no entry signal.
    const pendingResolution = yield* readPendingEnterContext(db, onChainPos);
    if (pendingResolution.kind === "lookup_failed") {
      // A failed metadata read proves nothing about whether this was OUR entry:
      // adopting now would save a zero-basis external row on top of the real
      // basis already in the database, and a healthy read never repairs that
      // classification. Leave the pool unresolved and retry next pass — the
      // stored context keeps its pool in the reconcile input (see
      // pendingEnterContextPools), so a launch-only pool is retried even after
      // it drops out of the scan set.
      unresolvedPoolAddresses.add(onChainPos.poolAddress);
      console.warn(
        `Reconciling: pending ENTER lookup failed for ${onChainPos.positionPubKey} on ${onChainPos.poolAddress} — holding the pool unresolved so adoption retries next pass`,
      );
      return;
    }
    if (pendingResolution.kind === "own") {
      console.warn(
        `Reconciling: resolved the engine's pending ENTER ${onChainPos.positionPubKey} in ${onChainPos.poolAddress} — preserving entry context (deposited $${pendingResolution.context.depositedUsd.toFixed(2)})`,
      );
    } else {
      console.warn(
        adoptedOutsideScanSet
          ? `Reconciling: adopted external position ${onChainPos.positionPubKey} in ${onChainPos.poolAddress} (pool not in scan set) — adding to tracking`
          : `Reconciling: discovered external position ${onChainPos.positionPubKey} in ${onChainPos.poolAddress} — adding to tracking`,
      );
    }
    const pool = yield* adapter.getPoolState(onChainPos.poolAddress).pipe(
      Effect.catch((err) => {
        console.error("Reconcile: failed to fetch pool state for external position", {
          pool: onChainPos.poolAddress,
          err: String(err),
        });
        unresolvedPoolAddresses.add(onChainPos.poolAddress);
        return Effect.succeed(null);
      }),
    );
    if (!pool) return;
    const pos: PositionRecord =
      pendingResolution.kind === "own"
        ? positionRecordFromPendingEnter(pendingResolution.context, pool, onChainPos)
        : externalPositionRecord(pool, onChainPos);
    trackedPositions.set(onChainPos.positionPubKey, pos);
    // Persist BEFORE clearing the pending context: a failed upsert leaves the
    // row only in memory, and clearing the context here would make a restart
    // adopt the position with a zero basis instead of its real cost.
    const saved = yield* db.savePosition(pos).pipe(
      Effect.map(() => true),
      Effect.catch((err) =>
        Effect.sync(() => {
          console.warn(
            `Reconciling: savePosition ${pos.positionId} failed (${err instanceof Error ? err.message : String(err)}) — keeping the pending ENTER context for the next pass`,
          );
          return false;
        }),
      ),
    );
    if (pendingResolution.kind === "own") {
      if (!saved) return;
      // One-shot context: the position is tracked now, so a later re-discovery
      // must not resurrect the pending basis on a reopened row.
      yield* db
        .setMetadata(pendingEnterMetadataKey(onChainPos.positionPubKey), "")
        .pipe(Effect.catch(() => Effect.void));
      forgetUnpersistedPendingEnter(onChainPos.positionPubKey);
      yield* memory
        .upsert({
          category: "warning",
          content: `Pending ENTER ${onChainPos.positionPubKey} in ${onChainPos.poolAddress} confirmed on-chain and adopted with its entry context (deposited $${pendingResolution.context.depositedUsd.toFixed(2)}).`,
          poolAddress: onChainPos.poolAddress,
        })
        .pipe(Effect.catch(() => Effect.void));
    } else {
      yield* memory
        .upsert({
          category: "warning",
          content: `External position ${onChainPos.positionPubKey} detected in ${onChainPos.poolAddress} and added to tracking.`,
          poolAddress: onChainPos.poolAddress,
        })
        .pipe(Effect.catch(() => Effect.void));
    }
  });
}

function reconcileUntrackedPosition(
  adapter: AdapterApi,
  db: DbApi,
  memory: MemoryApi,
  trackedPositions: Map<string, PositionRecord>,
  unresolvedPoolAddresses: Set<string>,
  watchedPoolSet: ReadonlySet<string>,
  adoptExternalPositions: boolean,
  chainConfirmed: boolean,
  onChainPos: ReconcilablePosition,
  paperMode = false,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const tombstone = yield* db
      .getMetadata(chainAbsentPubkeyKey(onChainPos.positionPubKey))
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (hasChainAbsentTombstone(tombstone)) {
      if (!chainConfirmed) {
        // A direct chain probe proved this account absent; only the lagging
        // Data API still lists it. Re-adopting would reopen the closed ledger
        // row with a zero basis (and could reset its fee totals).
        console.warn(
          `Reconciling: skipping adoption of ${onChainPos.positionPubKey} on ${onChainPos.poolAddress} — a direct chain probe proved it absent; waiting for fresh chain presence`,
        );
        yield* memory
          .upsert({
            category: "warning",
            content: `Position ${onChainPos.positionPubKey} on ${onChainPos.poolAddress} skipped during Data API reconcile: a direct chain probe previously proved it absent. Re-admission requires a fresh on-chain read.`,
            poolAddress: onChainPos.poolAddress,
          })
          .pipe(Effect.catch(() => Effect.void));
        return;
      }
      // Fresh chain presence supersedes the absence evidence.
      yield* db
        .setMetadata(chainAbsentPubkeyKey(onChainPos.positionPubKey), "")
        .pipe(Effect.catch(() => Effect.void));
    }
    const lowerBinId = onChainPos.lowerBinId;
    const upperBinId = onChainPos.upperBinId;
    if (lowerBinId === null || upperBinId === null) {
      unresolvedPoolAddresses.add(onChainPos.poolAddress);
      console.warn(
        `Reconciling: position ${onChainPos.positionPubKey} on ${onChainPos.poolAddress} exists but its range is unknown — skipping adoption and holding the pool unresolved`,
      );
      return;
    }
    const rangedOnChainPos: RangedReconcilablePosition = {
      ...onChainPos,
      lowerBinId,
      upperBinId,
    };
    const poolInScanSet = watchedPoolSet.has(onChainPos.poolAddress);
    if (shouldAdoptExternalPosition(adoptExternalPositions, poolInScanSet, paperMode)) {
      yield* discoverExternalPosition(
        adapter,
        db,
        memory,
        trackedPositions,
        unresolvedPoolAddresses,
        rangedOnChainPos,
        !poolInScanSet,
      );
      return;
    }
    yield* reportUnadoptedExternalPosition(memory, onChainPos);
  });
}

/** Drop Data API rows a direct probe disproved this pass (the feed lags). */
function filterDisprovedDatapiPositions(
  positions: ReadonlyArray<ReconcilablePosition>,
  source: "chain" | "datapi",
  disproved: ReadonlySet<string>,
): ReadonlyArray<ReconcilablePosition> {
  if (source !== "datapi" || disproved.size === 0) return positions;
  return positions.filter((position) => !disproved.has(position.positionPubKey));
}

export function reconcilePositions(
  adapter: AdapterApi,
  db: DbApi,
  memory: MemoryApi,
  trackedPositions: Map<string, PositionRecord>,
  poolsToScan: ReadonlyArray<string>,
  adoptExternalPositions = true,
  paperMode = false,
): Effect.Effect<PositionReconcileResult> {
  return Effect.gen(function* () {
    const walletAddress = resolveReconcileWallet(adapter);
    if (!walletAddress) {
      return { succeeded: true, unresolvedPoolAddresses: new Set<string>() };
    }

    const onChainPositions = yield* adapter.getAllWalletPositions(walletAddress).pipe(
      Effect.catch((err) => {
        console.error("Reconcile: failed to fetch on-chain positions — falling back to Data API", {
          err: String(err),
        });
        return Effect.succeed(null);
      }),
    );

    // Chain is authoritative. When the aggregate on-chain position read fails
    // (e.g. Helius 429 under load), fall back to the keyless Meteora Data API
    // crawl — but in ADD-ONLY mode: the Data API is a delayed third-party view
    // that can lag/omit a position, so it may discover new external positions
    // but must NEVER remove or range-sync an existing tracked position.
    let reconcilablePositions = onChainPositions;
    let source: "chain" | "datapi" = "chain";
    if (onChainPositions === null && adapter.getWalletPositionsFromDatapi) {
      reconcilablePositions = yield* adapter.getWalletPositionsFromDatapi(walletAddress).pipe(
        Effect.catch((err) => {
          console.error("Reconcile: Data API fallback also failed — skipping", {
            err: String(err),
          });
          return Effect.succeed(null);
        }),
      );
      if (reconcilablePositions !== null) source = "datapi";
    }

    if (reconcilablePositions === null) {
      yield* resolvePendingClosesDuringReconcile(adapter, db, memory, trackedPositions, "unknown");
      return {
        succeeded: false,
        unresolvedPoolAddresses: new Set(poolsToScan),
      };
    }

    // Match by position identity, not pool: a pool can hold several positions
    // (tight+wide pairs), so per-pool matching would conflate siblings.
    const onChainByPubkey = new Map(reconcilablePositions.map((p) => [p.positionPubKey, p]));
    const watchedPoolSet = new Set(poolsToScan);
    // A stored pending-ENTER context is UNFINISHED ADOPTION, not a scan-set
    // question: keep its pool in the reconcile input until the pending lookup
    // succeeds and the context is cleared. A launch-only pool drops out of the
    // caller's scan set, and with external adoption off the guard would skip it
    // before the lookup is retried — leaving a position that exists on-chain
    // without its ledger row.
    for (const poolAddress of yield* pendingEnterContextPools(db)) {
      watchedPoolSet.add(poolAddress);
    }
    const unresolvedPoolAddresses = new Set<string>();

    // Pending-close resolution: chain-only bulk authority on the chain path;
    // when reconcile falls back to the Data API (wallet-wide crawl failed),
    // pending closes still resolve via direct single-account getAccountInfo on
    // the stored positionPubKey. Other positions are never closed from the
    // Data API feed (add-only).
    const disprovedPendingPubkeys = yield* resolvePendingClosesDuringReconcile(
      adapter,
      db,
      memory,
      trackedPositions,
      source,
      onChainByPubkey,
    );
    if (source === "chain") {
      yield* pruneExternallyClosedPositions(db, memory, trackedPositions, onChainByPubkey);
    }

    // The Data API feed can lag a direct single-account probe: a position the
    // probe just proved absent must never be re-adopted from that same stale
    // feed (it would reopen the ledger row with a zero basis).
    const effectivePositions = filterDisprovedDatapiPositions(
      reconcilablePositions,
      source,
      disprovedPendingPubkeys,
    );

    const symbolPoolCache = new Map<string, PoolState | null>();
    for (const onChainPos of effectivePositions) {
      const tracked = trackedPositions.get(onChainPos.positionPubKey);
      if (tracked) {
        // Finish an adoption whose position-row upsert failed while the
        // position was already in memory: the tracked path never retried it.
        yield* completePendingEnterAdoption(db, memory, trackedPositions, tracked);
        // # Range-sync loop — chain-only (source authority). A tracked position
        // whose on-chain range moved under the same pubkey (e.g. an
        // externally-executed rebalance, or an atomic rebalance whose
        // confirmation errored after landing) is synced back to the real range
        // instead of deciding on stale bins. On the Data API path we do NOT
        // mutate a tracked position's range from a possibly-stale third-party
        // view — the chain read is the only authority that adjusts it.
        yield* syncDriftedPositionRange(db, memory, trackedPositions, tracked, onChainPos, source);
        // Mint-prefix symbols snapshotted at adoption are rewritten from the
        // pool's current mints/symbols (pool state is adapter-fetched, so this
        // is safe on either reconcile source).
        yield* syncPrefixSymbols(adapter, db, trackedPositions, tracked, symbolPoolCache);
        continue;
      }
      yield* reconcileUntrackedPosition(
        adapter,
        db,
        memory,
        trackedPositions,
        unresolvedPoolAddresses,
        watchedPoolSet,
        adoptExternalPositions,
        source === "chain",
        onChainPos,
        paperMode,
      );
    }

    return { succeeded: true, unresolvedPoolAddresses };
  });
}

// ─── Build the dependency layer ──────────────────────────────────────────────
